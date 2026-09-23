import {
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
  BackgroundJobs,
  finished,
  type BashInput,
  type JobRecord,
  type EvaluationExecutor,
} from "./jobs.js";
import { CompletionInbox } from "../pi/completion-inbox.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import { errorMessage } from "../util.js";

import { renderJob, renderJobList } from "./render.js";

const CUSTOM_TYPE = "evoresearch-background-jobs";
type SessionReader = Pick<ExtensionContext["sessionManager"], "getBranch">;
/** Receipts acknowledge terminal status delivery, not whether logs were read. */
export function backgroundReceipts(manager: SessionReader): Set<string> {
  const seen = new Set<string>();
  for (const entry of manager.getBranch()) {
    const details =
      entry.type === "custom_message" && entry.customType === CUSTOM_TYPE
        ? entry.details
        : entry.type === "message" && entry.message.role === "toolResult"
          ? entry.message.details
          : undefined;
    const ids = (details as { background_receipts?: unknown } | undefined)
      ?.background_receipts;
    if (Array.isArray(ids))
      for (const id of ids) if (typeof id === "string") seen.add(id);
  }
  return seen;
}

export function createBackgroundExtension(
  options: {
    root?: string;
    ownerSignal?: AbortSignal;
    guard?: ProcessGuard;
    shellPath?: () => string | undefined;
    evaluation?: EvaluationExecutor;
    isClosing?: () => boolean;
    hasQueuedMessages?: () => boolean;
    onError?: (error: unknown) => void;
  } = {},
) {
  let context: ExtensionContext | undefined;
  let jobs: BackgroundJobs | undefined;
  let owner: string | undefined;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waking = false;
  let piApi: ExtensionAPI | undefined;
  const closing = () => closed || (options.isClosing?.() ?? false);
  const seen = () =>
    context ? backgroundReceipts(context.sessionManager) : new Set<string>();
  const onError = (error: unknown) => {
    if (options.onError) options.onError(error);
    else if (context?.hasUI)
      context.ui.notify(
        "Background task error: " + errorMessage(error),
        "error",
      );
    else
      process.emitWarning(errorMessage(error), {
        code: "EVORESEARCH_BACKGROUND",
      });
  };
  const inbox = new CompletionInbox({
    pending: () => jobs?.pending() ?? [],
    seen,
    render: async (id) => renderJob(await jobs!.get(id)),
    message: (ids, texts) => ({
      customType: CUSTOM_TYPE,
      content: `Background tasks finished (${ids.length}). Review each task status below and inspect its log as needed.\n\n${texts.join("\n\n---\n\n")}`,
      display: true,
      details: { background_receipts: ids },
    }),
    isClosing: closing,
    hasQueuedMessages: () =>
      options.hasQueuedMessages?.() ?? context?.hasPendingMessages() ?? false,
    onError,
  });
  const hasUndeliveredResults = () => {
    const pending = jobs?.pending() ?? [];
    if (!pending.length) return false;
    const receipts = seen();
    return pending.some((id) => !receipts.has(id));
  };
  const wake = (delay = 0) => {
    if (
      timer ||
      waking ||
      !context ||
      !piApi ||
      closing() ||
      !inbox.canWakeAutomatically ||
      !hasUndeliveredResults()
    )
      return;
    // Events start delivery. Retry only while a completed result is undelivered:
    // Pi may still be settling/compacting, or user input may have priority.
    timer = setTimeout(() => {
      timer = undefined;
      const ctx = context!;
      waking = true;
      void inbox
        .wakeWhenIdle({
          get isIdle() {
            return context === ctx && ctx.isIdle() && !ctx.signal?.aborted;
          },
          sendCustomMessage: (message, settings) => {
            piApi!.sendMessage(message, settings);
            return Promise.resolve();
          },
        })
        .catch(onError)
        .finally(() => {
          waking = false;
          wake(250);
        });
    }, delay);
    timer.unref();
  };
  const bind = (ctx: ExtensionContext) => {
    if (closing()) throw new Error("This background task owner is closing.");
    const sessionId = ctx.sessionManager.getSessionId();
    if (owner && owner !== sessionId)
      throw new Error(
        "Background task owner changed without shutting down the previous session.",
      );
    context = ctx;
    owner = sessionId;
    jobs ??= new BackgroundJobs({
      root: options.root ?? resolve(getAgentDir(), "background-jobs"),
      sessionId,
      guard: options.guard,
      shellPath:
        options.shellPath ??
        (() =>
          SettingsManager.create(ctx.cwd, getAgentDir(), {
            projectTrusted: ctx.isProjectTrusted(),
          }).getShellPath()),
      evaluation: options.evaluation,
      onChange: wake,
    });
    return jobs;
  };
  const toolResult = (
    job: JobRecord,
    action: "start" | "get" | "stop" = "start",
    notice?: string,
  ) => {
    return {
      content: [
        {
          type: "text" as const,
          text: [notice, renderJob(job, action === "get")]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
      details: {
        job,
        background_receipts: finished(job.status) ? [job.job_id] : [],
      },
      isError:
        action === "start" &&
        ["failed", "timed_out", "interrupted"].includes(job.status),
    };
  };
  const extension: ExtensionFactory = (pi) => {
    piApi = pi;
    inbox.extension(pi);
    pi.on("session_start", (_event, ctx) => {
      bind(ctx);
    });
    pi.on("agent_start", (_event, ctx) => {
      bind(ctx);
    });
    pi.on("agent_end", (_event, ctx) => {
      if (closing()) return;
      bind(ctx);
      wake();
    });
    pi.on("session_shutdown", async (event) => {
      await close("Owning Pi session closed: " + event.reason + ".");
    });
    pi.registerTool({
      name: "background_bash",
      label: "Background bash",
      description:
        "Run a non-interactive shell command with background continuation. Wait up to wait seconds (default 3; null waits until completion); if still active, return its job_id while the SAME command continues. timeout, if supplied, limits actual execution in seconds and remains effective in the background. Omit timeout for no additional limit. No &, nohup, PTY, or stdin interaction is needed. Returns task status and a log path, never command output, even when the command finishes during the wait. Use read (offset/limit), grep, or permitted bash commands to inspect that file as needed. A queued task may not have created its log yet. To inspect progress, call bash_job get with a positive wait interval you choose for the task; it returns on completion or interval expiry. Then read/search the log and decide whether to continue or stop. Repeat only while checks are useful, adjusting the interval as needed; null waits until completion. If only the final result is needed, or progress looks normal and no further checks are useful, do other permitted work or end your turn. The task continues and completion automatically resumes this session, unless its final status was already delivered by a tool result. No periodic progress notifications are sent. Do not repeat a command just because this tool returned a running task.",
      parameters: Type.Object(
        {
          command: Type.String({ minLength: 1 }),
          cwd: Type.Optional(
            Type.String({
              description:
                "Working directory; defaults to this Agent's directory. Relative paths resolve from it.",
            }),
          ),
          description: Type.Optional(
            Type.String({
              description:
                "A short description for task lists and notifications.",
            }),
          ),
          wait: Type.Optional(
            Type.Union([Type.Number({ minimum: 0 }), Type.Null()], {
              description:
                "Seconds to wait for a result, default 3; null waits until completion. Zero returns as soon as registered; expiry does not stop the command.",
            }),
          ),
          timeout: Type.Optional(
            Type.Number({
              exclusiveMinimum: 0,
              description:
                "Maximum actual execution time in seconds. Omit for no additional limit. Queue time is excluded.",
            }),
          ),
          ...(options.evaluation
            ? {
                evaluation: Type.Optional(
                  Type.Boolean({
                    description:
                      "Declare a formal experiment. Completion includes result validation and SQLite recording, not just process exit.",
                  }),
                ),
              }
            : {}),
        },
        { additionalProperties: false },
      ),
      async execute(_id, input, signal, _update, ctx) {
        return toolResult(
          await bind(ctx).start(input as BashInput, ctx.cwd, signal),
        );
      },
    });
    pi.registerTool({
      name: "bash_job",
      label: "Bash task",
      description:
        "Manage background_bash tasks owned by this session. list shows active tasks; include_finished adds the latest 20 finished tasks. get returns command, timestamps, status, optional experiment information and the log path, without log contents; a failed task is still a successful status query. Completion is delivered automatically, so do not repeatedly get just to learn whether a task has finished. For progress checks, choose a positive wait interval based on the task; get returns on completion or interval expiry, then you read/search the log and decide whether to continue or stop. Adjust and repeat only while checks are useful. Otherwise do other permitted work or end your turn; completion automatically resumes this session unless a tool result already delivered the final status. wait defaults to 0, and null waits until completion. Expiry or cancellation of a get wait does not stop the task. stop cancels queued work or stops the process tree; stopping means exit is not yet confirmed. Read or search the log with read (offset/limit), grep, or permitted bash commands. Finished logs remain readable; receiving status does not mean you have read the log. This tool never starts or repeats a command.",
      parameters: Type.Object(
        {
          action: Type.Union([
            Type.Literal("list"),
            Type.Literal("get"),
            Type.Literal("stop"),
          ]),
          job_id: Type.Optional(
            Type.String({
              description:
                "Required for get and stop; use the ID returned by background_bash.",
            }),
          ),
          include_finished: Type.Optional(Type.Boolean()),
          wait: Type.Optional(
            Type.Union([Type.Number({ minimum: 0 }), Type.Null()], {
              description:
                "get only: seconds to wait, default 0; null waits until completion.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_id, input, signal, _update, ctx) {
        const manager = bind(ctx);
        if (input.action === "list") {
          if (input.job_id !== undefined || input.wait !== undefined)
            throw new Error("list accepts only include_finished.");
          const records = await manager.list(input.include_finished);
          const active = records.filter((job) => !finished(job.status));
          const completed = records.filter((job) => finished(job.status));
          const shown = [...active, ...completed.slice(0, 20)];
          return {
            content: [
              {
                type: "text" as const,
                text: renderJobList(shown, Math.max(0, completed.length - 20)),
              },
            ],
            details: {
              jobs: shown,
              omitted_finished: Math.max(0, completed.length - 20),
            },
          };
        }

        if (!input.job_id)
          throw new Error("job_id is required for " + input.action + ".");
        if (input.include_finished !== undefined)
          throw new Error("include_finished is only valid for list.");
        if (input.action === "stop") {
          if (input.wait !== undefined)
            throw new Error("stop accepts only job_id.");
          const previous = await manager.get(input.job_id);
          const job = await manager.stop(input.job_id, signal);
          const result = toolResult(
            job,
            "stop",
            finished(previous.status)
              ? "Task was already finished; no stop was needed."
              : job.status === "stopping"
                ? "Stop requested; process exit is not yet confirmed."
                : job.status === "stopped"
                  ? "Task stopped."
                  : "Task finished while stopping; inspect its status below.",
          );
          result.isError =
            !finished(previous.status) &&
            !!job.error &&
            ["failed", "stopping"].includes(job.status);
          return result;
        }
        return toolResult(
          await manager.get(input.job_id, input.wait, signal),
          "get",
        );
      },
    });
  };
  const close = (reason?: string): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    options.ownerSignal?.removeEventListener("abort", ownerStopped);
    if (timer) clearTimeout(timer);
    timer = undefined;
    // close marks cancellation synchronously, before the Supervisor closes its guard.
    return (closePromise = jobs?.close(reason) ?? Promise.resolve());
  };
  const ownerStopped = () => {
    const reason = options.ownerSignal?.reason;
    void close(
      reason instanceof Error
        ? reason.message
        : "Owning research role stopped.",
    ).catch(onError);
  };
  options.ownerSignal?.addEventListener("abort", ownerStopped, { once: true });
  if (options.ownerSignal?.aborted) ownerStopped();

  return {
    extension,
    close,
    activeCount: () => jobs?.activeCount() ?? 0,
    hasEvaluation: () => jobs?.hasEvaluation() ?? false,
    hasWork: () =>
      (jobs?.activeCount() ?? 0) > 0 ||
      (jobs?.pending().some((id) => !seen().has(id)) ?? false),
  };
}

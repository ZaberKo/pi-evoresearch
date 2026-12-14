import {
  getAgentDir,
  getMarkdownTheme,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { Type, type Static } from "typebox";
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
import { shellEnvironment, type ShellSettings } from "../pi/shell.js";

import { renderJob, renderJobList } from "./render.js";
import {
  BACKGROUND_JOBS_NOTIFICATION,
  BACKGROUND_JOBS_TITLE,
} from "./notification.js";

const bashJobParameters = Type.Object(
  {
    action: Type.Union([
      Type.Literal("list"),
      Type.Literal("get"),
      Type.Literal("stop"),
    ]),
    job_id: Type.Optional(
      Type.String({
        description:
          "Required for get and stop. Use the ID returned by background_bash.",
      }),
    ),
    include_finished: Type.Optional(
      Type.Boolean({
        description:
          "For list only. Set to true to also show the 20 most recently finished tasks. Defaults to false.",
      }),
    ),
    wait: Type.Optional(
      Type.Number({
        minimum: 0,
        description:
          "For get only. Maximum wait in seconds (finite, non-negative). Omit or use 0 to check immediately. null is invalid.",
      }),
    ),
  },
  { additionalProperties: false },
);

type SessionReader = Pick<ExtensionContext["sessionManager"], "getBranch">;

function receiptIds(details: unknown): string[] {
  const ids = (details as { background_receipts?: unknown } | undefined)
    ?.background_receipts;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/** Receipts acknowledge terminal status delivery, not whether logs were read. */
export function backgroundReceipts(manager: SessionReader): Set<string> {
  const seen = new Set<string>();
  for (const entry of manager.getBranch()) {
    const details =
      entry.type === "custom_message" &&
      entry.customType === BACKGROUND_JOBS_NOTIFICATION
        ? entry.details
        : entry.type === "message" && entry.message.role === "toolResult"
          ? entry.message.details
          : undefined;
    for (const id of receiptIds(details)) seen.add(id);
  }
  return seen;
}

export function createBackgroundExtension(
  options: {
    root?: string;
    ownerSignal?: AbortSignal;
    guard?: ProcessGuard;
    settings?: () => ShellSettings;
    evaluation?: EvaluationExecutor;
    isClosing?: () => boolean;
    hasQueuedMessages?: () => boolean;
    sendNotificationBatch?: (
      messages: Parameters<AgentSession["sendCustomMessage"]>[0][],
    ) => Promise<void>;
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
  let finishNativeWake: ((started: boolean) => void) | undefined;
  const closing = () => closed || (options.isClosing?.() ?? false);
  const settings = (ctx: ExtensionContext): ShellSettings =>
    options.settings?.() ??
    SettingsManager.create(ctx.cwd, getAgentDir(), {
      projectTrusted: ctx.isProjectTrusted(),
    });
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
    id: (id) => id,
    seen,
    render: async (id) => renderJob(await jobs!.get(id)),
    messages: (batch) =>
      batch.map(({ item: id, text }) => ({
        customType: BACKGROUND_JOBS_NOTIFICATION,
        content: `Background task finished.\n\n${text}`,
        display: true,
        details: { background_receipts: [id] },
      })),
    send:
      options.sendNotificationBatch ??
      ((messages) =>
        new Promise<void>((resolve, reject) => {
          const [message, ...remaining] = messages;
          if (!message) return resolve();
          // Pi can accept a wake while still dispatching settlement hooks and
          // start it later. Keep the reservation until Pi starts this run.
          finishNativeWake = (started) => {
            finishNativeWake = undefined;
            resolve();
            // A different extension's turn can run first. Only attach the
            // rest to our own turn, before Pi collects nextTurn messages.
            if (started && remaining.length) {
              const receipts = seen();
              for (const notice of remaining) {
                if (!receiptIds(notice.details).some((id) => receipts.has(id)))
                  piApi!.sendMessage(notice, { deliverAs: "nextTurn" });
              }
            }
          };
          try {
            piApi!.sendMessage(message, {
              triggerTurn: true,
              deliverAs: "followUp",
            });
          } catch (error) {
            finishNativeWake = undefined;
            reject(error);
          }
        })),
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
      shellPath: () => settings(context!).getShellPath(),
      evaluation: options.evaluation,
      onChange: wake,
      onError,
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
    pi.registerMessageRenderer?.(
      BACKGROUND_JOBS_NOTIFICATION,
      (message, { outputPad }, theme) => {
        const box = new Box(outputPad, 1, (text) =>
          theme.bg("customMessageBg", text),
        );
        box.addChild(
          new Text(
            theme.fg(
              "customMessageLabel",
              theme.bold(`[${BACKGROUND_JOBS_TITLE}]`),
            ),
            0,
            0,
          ),
        );
        box.addChild(new Spacer(1));
        const content =
          typeof message.content === "string"
            ? message.content
            : message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n");
        box.addChild(
          new Markdown(content, 0, 0, getMarkdownTheme(), {
            color: (text) => theme.fg("customMessageText", text),
          }),
        );
        return box;
      },
    );
    inbox.extension(pi);
    if (!options.sendNotificationBatch) {
      pi.on("before_agent_start", (event) => {
        if (
          event.messageType === "custom" &&
          event.message.customType === BACKGROUND_JOBS_NOTIFICATION
        )
          finishNativeWake?.(true);
      });
    }
    pi.on("session_start", (_event, ctx) => {
      bind(ctx);
    });
    pi.on("agent_start", (_event, ctx) => {
      bind(ctx);
    });
    pi.on("agent_settled", (_event, ctx) => {
      if (closing()) return;
      bind(ctx);
      wake();
    });
    pi.on("session_shutdown", async (event) => {
      await close("Owning Pi session closed: " + event.reason + ".");
    });
    pi.registerTool({
      name: "background_bash",
      // Starting a job changes which actions the owning Agent may perform.
      executionMode: "sequential",
      label: "Background bash",
      description: `Run a non-interactive shell command in the background without & or nohup. No PTY.
Returns the task ID (job_id), status and log path when available. The log contains stdout and stderr. If the read tool is available, use offset and limit to inspect selected lines.
If wait expires, the task continues. Do not launch it again. While the task is active, you can end your turn and wait for a completion notice.
Use bash_job with the job_id to check progress, wait or stop the task. The pi-subagents wait tool (bg_wait by default) cannot track these tasks.
Pi sends no periodic updates. If background_bash, bash_job get or bash_job stop returns the final status, Pi skips the separate notice. Listing tasks does not dismiss notices. Closing the session stops its tasks.`,
      parameters: Type.Object(
        {
          command: Type.String({ minLength: 1 }),
          cwd: Type.Optional(
            Type.String({
              description:
                "Defaults to the session's working directory. Relative paths resolve from there.",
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
                "Maximum wait in seconds (default 3). Use 0 to return after registration or null to wait until completion. Cancelling this call during the wait sends a stop request.",
            }),
          ),
          timeout: Type.Optional(
            Type.Number({
              exclusiveMinimum: 0,
              description:
                "Stop the command after this many seconds of execution, excluding queue time. Omit for no additional limit.",
            }),
          ),
          ...(options.evaluation
            ? {
                evaluation: Type.Optional(
                  Type.Boolean({
                    description:
                      'Run a formal experiment on the approved commit. Write outputs to the allocated run directory. Even if the command exits with code 0, wait for the final status. Only "succeeded" confirms that the measurements were accepted.',
                  }),
                ),
              }
            : {}),
        },
        { additionalProperties: false },
      ),
      async execute(_id, input, signal, _update, ctx) {
        if (typeof input.command !== "string" || !input.command.trim())
          throw new Error("command must not be empty.");
        const prefix = settings(ctx).getShellCommandPrefix();
        const command = prefix ? `${prefix}\n${input.command}` : input.command;
        return toolResult(
          await bind(ctx).start(
            { ...input, command } as BashInput,
            ctx.cwd,
            signal,
            shellEnvironment(ctx),
          ),
        );
      },
    });
    pi.registerTool({
      name: "bash_job",
      label: "Bash task",
      description: `Manage background_bash tasks in this session.
- list shows active tasks. Set include_finished to include the latest 20 finished tasks.
- get shows the command, timestamps, status and outcome. A failed task is a valid query result. Cancelling get or letting its wait expire does not stop the task.
- stop cancels a queued task or requests termination of the process tree. If the status is stopping, wait for the final status before deciding whether to retry.
Read the log for stdout and stderr. If get or stop returns the final status, Pi skips the separate completion notice.`,
      parameters: bashJobParameters,
      prepareArguments(args) {
        // Pi can coerce null on optional fields into an omitted argument.
        if ((args as { wait?: unknown } | null)?.wait === null)
          throw new Error(
            "wait must be a finite non-negative number of seconds. Omit it to check immediately.",
          );
        return args as Static<typeof bashJobParameters>;
      },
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
              ? "Task already finished. No action taken."
              : finished(job.status) && job.status !== "stopped"
                ? "The task finished during the stop request."
                : undefined,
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
    finishNativeWake?.(false);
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
    recordBeforeRequest: inbox.recordBeforeRequest.bind(inbox),
    close,
    activeCount: () => jobs?.activeCount() ?? 0,
    hasEvaluation: () => jobs?.hasEvaluation() ?? false,
    hasWork: () => (jobs?.activeCount() ?? 0) > 0 || hasUndeliveredResults(),
  };
}

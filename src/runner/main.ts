import type { ReviewerBackground } from "../pi/context.js";
import { withCommandGuard } from "../resources/commands.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../supervisor/researcher-context.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Role, SessionRef } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { Queries } from "../store/queries.js";
import type { Actor } from "../supervisor/service.js";
import { LLMScheduler } from "../llm/index.js";
import { createResearchSession } from "../pi/session.js";
import { submitResearchInput } from "../pi/ui.js";
import { bindRuntime, withRuntimeScope } from "../delegation/runtime-bridge.js";
import { AssistantActivity } from "../delegation/activity.js";
import { roleTools } from "./tools.js";
import { queryTools } from "../roles/query-tools.js";
import {
  recordSessionDisplay,
  observeSessionResponse,
} from "../pi/session-display.js";
import {
  researcherMemory,
  roleInstructions,
  roleTaskContext,
} from "../roles/prompts.js";
import { roleGuard, guardExtension } from "./guards.js";
import { managedBashTool, createEvaluationOperations } from "./shell.js";
import { createBackgroundExtension } from "../background/extension.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import type { ResearchSession } from "../pi/session.js";
import { request, requestControl } from "./rpc.js";
import { readAt } from "../git.js";
import {
  inboxMessageIds,
  acknowledgeRecordedMessages,
  isWorkerNotification,
  WorkerInbox,
} from "./worker-inbox.js";
import { errorMessage, hash, id, sleep } from "../util.js";
import { processIdentity } from "../process/identity.js";
import { SessionPublisher } from "./session-publisher.js";

export interface RunnerOptions {
  role: Role;
  researchId: string;
  dbPath: string;
  workerId?: string;
  reviewRequestId?: string;
  token: string;
  nonce: string;
  agentDir?: string;
  modelRuntime?: ModelRuntime;
  signal?: AbortSignal;
  shellGuard?: ProcessGuard;
  reviewerContext?: ReviewerBackground;
  onReviewerContext?: (context: ReviewerBackground) => void;
  onSession?: (handle: ResearchSession | undefined) => void;
}
import {
  durableSessionReference,
  lastAssistant,
  roleMailbox,
  settledRoleError,
} from "./lifecycle.js";
export {
  durableSessionReference,
  roleMailbox,
  settledRoleError,
} from "./lifecycle.js";

export function runRole(options: RunnerOptions): Promise<void> {
  if (
    typeof options.token !== "string" ||
    !options.token.trim() ||
    typeof options.nonce !== "string" ||
    !options.nonce.trim()
  )
    return Promise.reject(
      new Error(
        "Role capability and launch nonce must be provided explicitly.",
      ),
    );
  const scope =
    "role:" + options.researchId + ":" + options.role + ":" + options.nonce;
  return withRuntimeScope(scope, () =>
    withCommandGuard(options.shellGuard, () => runRoleInScope(options, scope)),
  );
}
async function runRoleInScope(
  options: RunnerOptions,
  scope: string,
): Promise<void> {
  const store = new Store(options.dbPath);
  try {
    await runRoleWithStore(options, scope, store);
  } finally {
    store.close();
  }
}
async function runRoleWithStore(
  options: RunnerOptions,
  scope: string,
  store: Store,
): Promise<void> {
  const research = store.getResearch(options.researchId);
  const role = options.role;
  const token = options.token;
  const worker = options.workerId
    ? store.worker(options.researchId, options.workerId)
    : undefined;
  if (role !== "researcher" && !worker)
    throw new Error("Worker identity is required.");
  if (role === "reviewer" && !options.reviewRequestId)
    throw new Error("Reviewer request identity is required.");
  const actor: Actor & { nonce: string } = {
    role,
    worker_id: worker?.worker_id,

    token,
    nonce: options.nonce,
  };
  const capability = store.capability(token);
  if (
    !capability ||
    capability.research_id !== research.research_id ||
    capability.role !== role ||
    capability.worker_id !== (worker?.worker_id ?? null)
  )
    throw new Error("Runner capability does not match the role.");
  const agentDir = options.agentDir ?? dirname(dirname(options.dbPath));
  const cwd =
    role === "researcher" ? research.directory : worker!.worktree_path;
  const controller = new AbortController();
  let handle: Awaited<ReturnType<typeof createResearchSession>> | undefined;
  const abort = () => {
    controller.abort();
    if (handle) {
      void handle.abort().catch(() => {});
    }
  };
  if (options.signal?.aborted) abort();
  const controlOperations = new Set([
    "register",
    "session",
    "researcher_activity",
    "acknowledge",
    "failed",
    "evaluation_process",
    "cancel_evaluation_request",
    "finish_evaluation",
    "close_worker",
    "review_result",
  ]);
  const rpc = <T>(
    method: string,
    args: Record<string, unknown> = {},
    requestId = id(),
    signal = controller.signal,
  ) =>
    (controlOperations.has(method) ? requestControl<T> : request<T>)(
      store,
      research.research_id,
      "supervisor",
      method,
      { actor, ...args },
      requestId,
      signal,
    );
  let unbind: () => void = () => {};
  let unsubscribe: () => void = () => {};
  let fatal: unknown;
  let failed = false;
  let closing = false;
  let completionRecorded = false;
  let refreshed = false;
  let firstTurnDone = false;
  const reportFailure = (error: unknown, lastResponse?: string) =>
    rpc(
      "failed",
      {
        error: errorMessage(error),
        last_response: lastResponse,
        review_request_id: options.reviewRequestId,
      },
      id(),
      AbortSignal.timeout(1500),
    );
  const failRole = (error: unknown) => {
    if (closing || controller.signal.aborted || options.signal?.aborted) return;
    fatal = error;
    // Report independently of an in-flight model/tool call, then stop accepting work.
    void reportFailure(error).catch(() => {});
    abort();
  };
  const background = createBackgroundExtension({
    root: resolve(agentDir, "background-jobs"),
    ownerSignal: options.signal,
    guard: options.shellGuard,
    settings: () => handle!.session.settingsManager,
    isClosing: () =>
      closing || controller.signal.aborted || fatal !== undefined,
    hasQueuedMessages: () => handle?.session.agent.hasQueuedMessages() ?? false,
    onError: failRole,
    evaluation:
      role === "worker"
        ? async (input, execution) => {
            const operations = createEvaluationOperations(
              store,
              research.research_id,
              worker!,
              actor,
              {
                guard: options.shellGuard,
                ownerSignal: options.signal,
                shellPath: handle?.session.settingsManager.getShellPath(),
                onPhase: execution.phase,
                onExit: execution.exited,
                onTerminationError: execution.terminationError,
                onStorageError: failRole,
                onEvaluation: (run) =>
                  execution.allocated(
                    {
                      evaluation_id: run.evaluation_id,
                      run_number: run.run_number,
                      directory: run.output_directory,
                      code_commit: run.code_commit,
                      output_commit: run.output_commit,
                      archive_error: run.archive_error,
                    },
                    run.log_path,
                  ),
              },
            );
            return operations.exec(input.command, input.cwd, {
              signal: execution.signal,
              timeout: input.timeout,
              env: execution.env,
              onData() {}, // The experiment log retains the full output.
            });
          }
        : undefined,
  });
  const activity = new AssistantActivity(() => handle?.manager);
  const queuedMessages = new Set<string>();
  const workerInbox = new WorkerInbox({
    pending: () => store.messages(research.research_id, true),
    seen: () => (handle ? inboxMessageIds(handle.manager) : new Set()),
    isClosing: () =>
      closing || controller.signal.aborted || fatal !== undefined,
    hasQueuedMessages: () => handle?.session.agent.hasQueuedMessages() ?? false,
    render: async (message) => {
      if (!["result", "worker_abandoned"].includes(message.kind))
        return message.text;
      const result = store.worker(research.research_id, message.worker_id!);
      if (!result.final_commit || !result.report)
        throw new Error(
          "Completed Worker has no committed report: " + result.worker_id,
        );
      const report = await readAt(
        result.worktree_path,
        result.final_commit,
        experimentRelativePath(result) + "/report.md",
      );
      return `${message.text}\n\nReport Markdown:\n${report}`;
    },
    onError: failRole,
  });
  const inFlightCommands = new Set<string>();
  const maintenance = new Set<Promise<unknown>>();
  let activityReports: Promise<unknown> = Promise.resolve();
  let sessionPublisher: SessionPublisher | undefined;
  let promptWork: Promise<unknown> | undefined;
  const runtime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: resolve(agentDir, "auth.json"),
      modelsPath: resolve(agentDir, "models.json"),
      allowModelNetwork: false,
    }));
  const scheduler = new LLMScheduler(
    store,
    research.research_id,
    role + (worker ? ":" + worker.worker_id : "") + ":" + actor.nonce,
    controller.signal,
    {
      onUnresponsiveCancellation: failRole,
      onInfrastructureFailure: failRole,
    },
  );
  try {
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const dynamicWorker = () =>
      worker ? store.worker(research.research_id, worker.worker_id) : undefined;
    const guard = roleGuard(role, research, worker, {
      ownerSessionId: () => handle?.manager.getSessionId() ?? null,
      workerNow: dynamicWorker,
      activeHelpers: () => activity.count(),
      activeBackgroundJobs: background.activeCount,
      pendingBackgroundResults: background.hasWork,
      pendingEvaluation: background.hasEvaluation,
      closing: () => closing,
    });
    const queries =
      role === "worker"
        ? []
        : queryTools(new Queries(store, research.research_id));
    const helperBash = options.shellGuard
      ? managedBashTool(
          cwd,
          options.shellGuard,
          () => handle!.session.settingsManager,
        )
      : undefined;
    unbind = bindRuntime(scope, {
      get providers() {
        return runtime.getProviders().map(scheduler.providerGate);
      },
      queryTools: helperBash ? [...queries, helperBash] : queries,
      guard,
    });
    let reviewDecision: "approved" | "changes_requested" | undefined;
    const tools = roleTools({
      role,
      worker,
      activity,
      background,
      handle: () => handle!,
      rpc,
      shellGuard: options.shellGuard,
      cwd,
      isClosing: () => closing,
      onReviewDecision: (decision) => {
        reviewDecision = decision;
      },
      onRefresh: () => {
        refreshed = true;
        closing = true;
      },
      onComplete: () => {
        completionRecorded = true;
        closing = true;
      },
    });
    const prompt = roleTaskContext(
      role,
      research,
      worker,
      role === "reviewer"
        ? store
            .reviews(research.research_id, worker!.worker_id)
            .find((r) => r.review_id === options.reviewRequestId)
            ?.reviewed_commit
        : undefined,
    );
    let sessionRef: SessionRef | null =
      role === "researcher"
        ? research.researcher_session
        : role === "worker"
          ? null
          : (() => {
              const round = store
                .reviews(research.research_id, worker!.worker_id)
                .find((r) => r.review_id === options.reviewRequestId);
              return (
                store
                  .reviews(research.research_id, worker!.worker_id)
                  .findLast(
                    (r) =>
                      r.review_id !== options.reviewRequestId &&
                      r.reviewer_id === round?.reviewer_id &&
                      r.session,
                  )?.session ?? null
              );
            })();
    const initialContext =
      role === "researcher"
        ? store.metadata<ResearcherContext>(
            researcherContextKey(research.research_id),
          )
        : undefined;
    // A refresh reuses the session ID; application is tracked per request.
    const pendingContext = initialContext?.applied_session_id
      ? undefined
      : initialContext;
    handle = await createResearchSession({
      role,
      signal: controller.signal,
      cwd,
      configRoot: researchTask(research).repo,
      config: research.config.effective,
      modelDefaults: research.config.pi_model_defaults,
      initialPrompt: prompt,
      systemInstructions: roleInstructions(role),
      sessionRef,
      refreshSource: pendingContext?.source,
      reloadNotice: pendingContext?.notice,
      allowInterruptedSource:
        role === "researcher" && initialContext?.kind !== "refresh",
      parentRef:
        role === "worker" && worker!.parent_worker_id
          ? store.worker(research.research_id, worker!.parent_worker_id).session
          : undefined,
      researcherSessionSnapshot:
        role === "reviewer" ? worker!.researcher_session_snapshot : undefined,
      reviewerContext: options.reviewerContext,
      onReviewerContext: options.onReviewerContext,
      onInitializationFailure: async (manager) => {
        const ref = await durableSessionReference(manager);
        if (!ref)
          throw new Error(
            "The failed initialization session was not persisted.",
          );
        await rpc(
          "session",
          { session: ref, initialization_failed: true },
          id(),
          AbortSignal.timeout(1500),
        );
      },
      // The owning role receives its queries explicitly. Helper discovery may
      // load the framework extension, but parent tools must not depend on it.
      customTools: [...queries, ...tools],
      providerGate: scheduler.providerGate,
      factsPrompt:
        role === "researcher"
          ? () => researcherMemory(store.snapshot(research.research_id))
          : undefined,
      modelRuntime: runtime,
      activity,
      onActivityChange:
        role === "researcher"
          ? (active) => {
              // Preserve transition order across asynchronous supervisor RPCs.
              activityReports = activityReports
                .then(() => {
                  if (closing || fatal || controller.signal.aborted) return;
                  return rpc("researcher_activity", {
                    status: active ? "running" : "idle",
                  });
                })
                .catch((error) => {
                  if (!closing && !controller.signal.aborted) fatal = error;
                });
            }
          : undefined,
      agentDir,
      extensionFactories: [
        guardExtension(guard),
        background.extension,
        ...(role === "researcher" ? [workerInbox.extension] : []),
      ],
    });
    if (role === "researcher" || role === "worker") {
      const previousFinish = handle.session.agent.finishTurn;
      // Native stop boundary runs after every result in the tool batch is saved,
      // before another model request or queued follow-up is consumed.
      handle.session.agent.finishTurn = (turn, signal) =>
        refreshed || completionRecorded
          ? { action: "end" }
          : previousFinish?.(turn, signal);
    }
    options.onSession?.(handle);
    if (controller.signal.aborted) abort();
    // Worker and its helpers have no population queries.
    for (const tool of ["subagent", ...queries.map((tool) => tool.name)])
      if (!handle.session.getAllTools().some((t) => t.name === tool))
        throw new Error("Required research tool is missing: " + tool);
    const identity = await processIdentity(process.pid);
    if (!identity) throw new Error("Cannot verify runner process identity.");
    recordSessionDisplay(handle.manager, handle.session);
    let persisted = false;
    try {
      await stat(handle.sessionRef().file_path);
      persisted = true;
    } catch {}
    await rpc("register", {
      context_request_id: pendingContext?.request_id,
      session_id: handle.manager.getSessionId(),
      pid: process.pid,
      process_start_identity: identity,
      session: persisted ? handle.sessionRef() : null,
    });
    sessionPublisher = new SessionPublisher({
      capture: () => {
        recordSessionDisplay(handle!.manager, handle!.session);
        return durableSessionReference(handle!.manager);
      },
      publish: async (ref, signal) => {
        await rpc("session", { session: ref }, id(), signal);
      },
      signal: controller.signal,
      onError: (error) => {
        if (!controller.signal.aborted) fatal = error;
      },
    });
    const saveSession = () => sessionPublisher!.flush();
    unsubscribe = handle.session.subscribe((event) => {
      observeSessionResponse(handle!.session, event);
      if (
        [
          "message_end",
          "entry_appended",
          "compaction_end",
          "agent_settled",
        ].includes(event.type)
      ) {
        sessionPublisher!.changed();
      }
      if (event.type === "agent_settled") firstTurnDone = true;
      // agent_end can precede Pi's overflow compaction and retry. Only a fully
      // settled native run can establish that the role request finally failed.
      const settledError = settledRoleError(event, handle!.session);
      if (settledError) fatal = settledError;
    });
    sessionPublisher.changed();
    const failPrompt = (error: unknown) => {
      fatal = error;
    };
    const startPrompt = (message: string) => {
      firstTurnDone = false;
      promptWork = handle!
        .promptWhenReady(message)
        .catch(failPrompt)
        .finally(() => {
          firstTurnDone = true;
          sessionPublisher!.changed();
        });
    };
    if (!completionRecorded) {
      let firstInput =
        role === "reviewer" || !(sessionRef || initialContext?.source)
          ? handle.initialPrompt
          : "Continue from the supplied context and current research records. Check existing Worker results and unfinished work before proposing experiments or repeating actions whose outcomes are uncertain.";
      // Registration can keep a recovered context paused (user decision or
      // budget expiry). Make that current state explicit before its first turn.
      if (
        role === "researcher" &&
        store.getResearch(research.research_id).status !== "running"
      )
        firstInput +=
          "\nResearch is currently paused. Collect and summarize existing Worker results; do not launch new Workers until the user resumes research.";
      startPrompt(firstInput);
    }
    while (!controller.signal.aborted) {
      if (fatal) throw fatal;
      if (
        role === "researcher" &&
        store.metadata<{ nonce: string }>(
          "runtime:" + research.research_id + ":researcher",
        )?.nonce !== actor.nonce
      )
        break;
      const mailbox = roleMailbox(role, worker?.worker_id);
      for (const item of mailbox
        ? store.pending(research.research_id, mailbox)
        : []) {
        if (inFlightCommands.has(item.id)) continue;
        // Helpers can deliver native continuation messages without going through
        // our inbox adapter. Begin compact only after their notifications settle.
        if (
          item.method === "compact" &&
          !closing &&
          !activity.ready(firstTurnDone && handle.session.isIdle)
        )
          continue;
        inFlightCommands.add(item.id);
        let promise: Promise<unknown>;
        if (item.method === "compact" && !closing) {
          promise = handle
            .compactWhenIdle(
              (JSON.parse(item.args) as { instructions?: string }).instructions,
            )
            .then(async () => {
              await saveSession();
              store.finish(item.id, {});
            });
        } else
          promise = Promise.reject(
            new Error(
              closing
                ? "Role is closing."
                : "Unknown role command: " + item.method,
            ),
          );
        const tracked = promise
          .catch((error) => store.finish(item.id, null, errorMessage(error)))
          .finally(() => {
            inFlightCommands.delete(item.id);
            maintenance.delete(tracked);
          });
        maintenance.add(tracked);
      }
      if (role === "researcher") {
        const pending = store.messages(research.research_id, true);
        const seen = await acknowledgeRecordedMessages(
          pending,
          handle.manager,
          saveSession,
          async (messageIds) => {
            await rpc(
              "acknowledge",
              { message_ids: messageIds },
              "ack:" + hash(JSON.stringify(messageIds)),
            );
            for (const messageId of messageIds)
              queuedMessages.delete(messageId);
          },
        );
        for (const message of pending) {
          if (seen.has(message.message_id)) continue;
          // Refresh still acknowledges batches already recorded by this
          // session, but leaves every undelivered message for the successor.
          if (closing) continue;
          if (isWorkerNotification(message)) continue;
          if (queuedMessages.has(message.message_id)) continue;
          // Human input uses native Pi command/template/input-hook dispatch.
          // Pause gates new Worker admission, not Researcher conversations.
          if (message.kind === "user") {
            // Pi persists a new session at its first user or assistant message.
            // Keep early user input queued until that native file exists.
            if (!(await durableSessionReference(handle.manager))) continue;
            handle.manager.appendCustomEntry("evoresearch.input_delivery", {
              message_id: message.message_id,
              text: message.text,
              mode: message.mode,
            });
            // Persist the delivery attempt before invoking commands. A crash
            // must never silently execute an uncertain command a second time.
            if (!(await saveSession()))
              throw new Error(
                "Cannot dispatch input before its native session is durable",
              );
            // A native command may refresh/close this Researcher immediately.
            // Acknowledge the durable attempt before invoking it, rather than
            // depending on a later mailbox pass in the old session.
            await rpc(
              "acknowledge",
              { message_ids: [message.message_id] },
              "ack:" + message.message_id,
            );
            queuedMessages.add(message.message_id);
            const delivery = submitResearchInput(
              handle,
              message.text,
              message.mode,
            )
              .catch(async (error) => {
                if (controller.signal.aborted) return;
                await handle!.sendCustomMessage({
                  customType: "evoresearch-input-error",
                  content: "Input was not completed: " + errorMessage(error),
                  display: true,
                  details: { message_id: message.message_id },
                });
              })
              .catch(failPrompt)
              .finally(() => {
                sessionPublisher!.changed();
                maintenance.delete(delivery);
              });
            maintenance.add(delivery);
            continue;
          }
          queuedMessages.add(message.message_id);
          const sending = handle.sendCustomMessage(
            {
              customType: "evoresearch-inbox",
              content: message.text,
              display: true,
              details: {
                message_ids: [message.message_id],
                kind: message.kind,
              },
            },
            {
              triggerTurn: true,
              deliverAs: message.mode === "steer" ? "steer" : "followUp",
            },
          );
          void sending.catch(failPrompt);
          sessionPublisher.changed();
        }
        // Busy roles consume reports at agent_before_settle. A result arriving
        // after settlement needs an explicit native wake-up. Process ordinary
        // inbox messages first so reports cannot jump ahead of queued input.
        if (firstTurnDone && pending.some(isWorkerNotification))
          void handle
            .runInScope(() =>
              workerInbox.wakeWhenIdle({
                get isIdle() {
                  return handle!.session.isIdle;
                },
                sendCustomMessage: handle!.sendCustomMessage,
              }),
            )
            .catch(failPrompt);
      }
      const roleReady = () =>
        !background.hasWork() && activity.ready(handle!.session.isIdle);
      const settled = firstTurnDone && roleReady();
      if (role === "reviewer" && settled) {
        await handle.session.waitForIdle();
        await saveSession();
        if (!roleReady()) continue;
        if (!reviewDecision)
          throw new Error(
            "Reviewer ended without recording a review decision.",
          );
        const feedback = lastAssistant(handle.session);
        if (!feedback.trim())
          throw new Error("Reviewer ended without feedback.");
        await rpc(
          "review_result",
          {
            review_request_id: options.reviewRequestId,
            result: { feedback, decision: reviewDecision },
            session: handle.sessionRef(),
          },
          "review-feedback:" + options.reviewRequestId,
        );
        closing = true;
        break;
      }
      if (role === "worker" && settled) {
        if (completionRecorded) {
          await Promise.all(maintenance);
          await saveSession();
          if (!roleReady()) continue;
          await rpc(
            "close_worker",
            { session: handle.sessionRef() },
            "close:" + worker!.worker_id,
          );
          break;
        }
        const current = dynamicWorker()!;
        if (TERMINAL_WORKERS.has(current.status)) break;
        throw Object.assign(
          new Error(
            "The Worker ended without a recorded result or an explicit abandonment report.",
          ),
          { lastResponse: lastAssistant(handle.session) },
        );
      }
      if (refreshed && !handle.session.isStreaming) {
        await Promise.all(maintenance);
        await saveSession();
        break;
      }
      // Native plugin notifications may start another turn; no unconditional agent_end wake-up.
      await sleep(150);
    }
    if (controller.signal.aborted) await handle.abort();
    await promptWork;
    await saveSession();
  } catch (error) {
    failed = true;
    if (!controller.signal.aborted) {
      try {
        await reportFailure(
          error,
          (error as { lastResponse?: string })?.lastResponse,
        );
      } catch {}
    }
    throw error;
  } finally {
    const interrupted = controller.signal.aborted;
    closing = true;
    abort();
    options.onSession?.(undefined);
    unsubscribe();
    options.signal?.removeEventListener("abort", abort);
    const cleanupErrors: unknown[] = [];
    const cleanup = async (operation: () => unknown) => {
      try {
        await operation();
      } catch (error) {
        cleanupErrors.push(error);
      }
    };
    // Each owner must close even if a previous cleanup operation fails.
    await cleanup(() => sessionPublisher?.stop());
    await cleanup(() => background.close());
    await cleanup(() => handle?.dispose());
    // Failure and stop can bypass the loop's last session save. Publish the
    // settled transcript using a separate, bounded cleanup signal.
    if ((interrupted || failed) && sessionPublisher)
      await cleanup(() => sessionPublisher!.flush(AbortSignal.timeout(1500)));
    await Promise.allSettled([...maintenance, activityReports]);
    unbind();
    // Keep the original failure when one exists; cleanup cannot mask it.
    if (!failed && cleanupErrors.length)
      throw new AggregateError(cleanupErrors, "Agent cleanup failed");
  }
}

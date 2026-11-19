import { setTimeout as delay } from "node:timers/promises";
import { ModelControl } from "../pi/model-control.js";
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
import { PopulationReader } from "../store/population.js";
import type { Actor } from "../supervisor/service.js";
import { readRoleRuntime } from "../supervisor/role-runtime.js";
import { LLMScheduler } from "../llm/index.js";
import { createResearchSession } from "../pi/session.js";
import { bindRuntime, withRuntimeScope } from "../delegation/runtime-bridge.js";
import { AssistantActivity } from "../delegation/activity.js";
import { roleTools } from "./tools.js";
import { queryTools } from "../roles/query-tools.js";
import {
  recordSessionDisplay,
  observeSessionResponse,
} from "../pi/session-display.js";
import {
  researcherInitialMessage,
  researcherContinuationMessage,
  roleInstructions,
  roleTaskContext,
} from "../roles/prompts.js";
import { roleGuard, guardExtension } from "./guards.js";
import { managedBashTool, createEvaluationOperations } from "./shell.js";
import { createBackgroundExtension } from "../background/extension.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import type { ResearchSession } from "../pi/session.js";
import { request } from "./rpc.js";
import { readCommittedText } from "../git.js";
import { inboxMessageIds, NotificationInbox } from "./notification-inbox.js";
import { errorMessage, hash, id, sleep } from "../util.js";
import { processIdentity } from "../process/identity.js";
import { SessionPublisher } from "./session-publisher.js";
import { ResearcherInbox } from "./researcher-inbox.js";

export interface RunnerOptions {
  role: Role;
  researchId: string;
  dbPath: string;
  workerId?: string;
  reviewRequestId?: string;
  token: string;
  nonce: string;
  agentDir?: string;
  projectTrusted?: boolean;
  modelRuntime?: ModelRuntime;
  signal?: AbortSignal;
  shellGuard?: ProcessGuard;
  reviewerContext?: ReviewerBackground;
  onReviewerContext?: (context: ReviewerBackground) => void;
  onSession?: (handle: ResearchSession | undefined) => void;
  onContextReset?: () => void;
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
  const rpc = <T>(
    method: string,
    args: Record<string, unknown> = {},
    requestId = id(),
    signal = controller.signal,
  ) =>
    request<T>(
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
  let refreshRequestId: string | undefined;
  let firstTurnDone = false;
  let initialNotificationsRecorded = false;
  // Final records may outlive ordinary work cancellation. Process shutdown
  // owns the exit deadline; individual publications have no separate timeout.
  const finalRecordsSignal = new AbortController().signal;
  const reportFailure = (error: unknown, lastResponse?: string) =>
    rpc(
      "failed",
      {
        error: errorMessage(error),
        last_response: lastResponse,
        review_request_id: options.reviewRequestId,
      },
      id(),
      finalRecordsSignal,
    );
  const failRole = (error: unknown) => {
    if (closing || controller.signal.aborted || options.signal?.aborted) return;
    fatal = error;
    // Report independently of an in-flight model/tool call, then stop accepting work.
    void reportFailure(error).catch(() => {});
    abort();
  };
  const ownStatus = (): string =>
    role === "researcher"
      ? store.getResearch(research.research_id).researcher_status
      : role === "worker"
        ? store.worker(research.research_id, worker!.worker_id).status
        : (store
            .reviews(research.research_id, worker!.worker_id)
            .find((r) => r.review_id === options.reviewRequestId)?.status ??
          "interrupted");
  const isClosed = (status: string) =>
    [
      "failed",
      "interrupted",
      "cancelled",
      "cancelling",
      "stopped",
      "completed",
      "abandoned",
    ].includes(status);
  const mayRequest = () =>
    store.getResearch(research.research_id).status === "running" &&
    ownStatus() !== "api_error" &&
    !isClosed(ownStatus());
  const waitBeforeRequest = async (signal = controller.signal) => {
    signal = AbortSignal.any([signal, controller.signal]);
    while (true) {
      signal.throwIfAborted();
      if (
        store.getResearch(research.research_id).status === "stopped" ||
        isClosed(ownStatus())
      )
        throw new Error("Agent is no longer available for model requests.");
      if (mayRequest()) return;
      await delay(40, undefined, { signal });
    }
  };
  const background = createBackgroundExtension({
    root: resolve(agentDir, "background-jobs"),
    ownerSignal: options.signal,
    canDeliver: mayRequest,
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
  const notifications = new NotificationInbox({
    pending: () => store.messages(research.research_id, true),
    canDeliver: mayRequest,
    seen: () => (handle ? inboxMessageIds(handle.manager) : new Set()),
    isClosing: () =>
      closing ||
      refreshRequestId !== undefined ||
      controller.signal.aborted ||
      fatal !== undefined,
    hasQueuedMessages: () => handle?.session.agent.hasQueuedMessages() ?? false,
    send: (messages) => handle!.sendNotificationBatch(messages),
    render: async (message) => {
      if (!["result", "worker_abandoned"].includes(message.kind))
        return message.text;
      const result = store.worker(research.research_id, message.worker_id!);
      if (!result.final_commit || !result.report)
        throw new Error(
          "Completed Worker has no committed report: " + result.worker_id,
        );
      const report = await readCommittedText(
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
  let researcherInbox: ResearcherInbox | undefined;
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
      waitBeforeRequest,
      canRequest: mayRequest,
    },
  );
  const modelControl = new ModelControl({
    signal: controller.signal,
    waitBeforeRequest,
    isRequestFailure: scheduler.isRequestFailure,
    recover: async (message, operation, signal = controller.signal) => {
      await rpc(
        "api_error",
        {
          error: message.errorMessage ?? "Model request failed",
          operation,
        },
        id(),
        signal,
      );
      await waitBeforeRequest(signal);
    },
    beforeRequest: async () => {
      if (!handle || closing || refreshRequestId) return;
      const leaf = handle.manager.getLeafId();
      await background.recordBeforeRequest(handle.manager);
      if (role === "researcher") {
        // Restart preparation already recorded one batch before the resume input.
        // New arrivals belong to the next request, after this continuation.
        if (!initialNotificationsRecorded)
          await notifications.recordBeforeRequest(handle.manager);
        initialNotificationsRecorded = false;
      }
      handle.session.refreshContext();
      if (handle.manager.getLeafId() !== leaf) options.onContextReset?.();
      sessionPublisher?.changed();
      if (
        role === "researcher" &&
        store.getResearch(research.research_id).researcher_session
          ?.session_id !== handle.manager.getSessionId()
      ) {
        // Pin the first saved input before model/tool execution can be interrupted.
        await sessionPublisher!.flush();
      }
    },
    changed: () => {
      options.onContextReset?.();
      sessionPublisher?.changed();
    },
    onError: failRole,
  });
  try {
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const dynamicWorker = () =>
      worker ? store.worker(research.research_id, worker.worker_id) : undefined;
    const guard = roleGuard(role, research, worker, {
      ownerSessionId: () => handle?.manager.getSessionId() ?? null,
      workerNow: dynamicWorker,
      activeHelpers: () => activity.count(),
      waitToolName: () => activity.waitToolName,
      activeBackgroundJobs: background.activeCount,
      pendingBackgroundResults: background.hasWork,
      pendingEvaluation: background.hasEvaluation,
      closing: () => closing || refreshRequestId !== undefined,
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
      isClosing: () => closing || refreshRequestId !== undefined,
      onReviewDecision: (decision) => {
        reviewDecision = decision;
      },
      onRefresh: (requestId) => {
        refreshRequestId = requestId;
      },
      onComplete: () => {
        completionRecorded = true;
        closing = true;
      },
    });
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
    const pendingContext = initialContext?.applied_session_id
      ? undefined
      : initialContext;
    const prompt =
      role === "researcher"
        ? researcherInitialMessage(
            store.snapshot(research.research_id),
            pendingContext?.notice,
          )
        : roleTaskContext(
            role,
            research,
            worker,
            role === "reviewer"
              ? store
                  .reviews(research.research_id, worker!.worker_id)
                  .find((r) => r.review_id === options.reviewRequestId)
                  ?.reviewed_commit
              : undefined,
            role === "reviewer" && sessionRef !== null,
          );
    handle = await createResearchSession({
      role,
      modelControl,
      signal: controller.signal,
      cwd,
      configRoot: researchTask(research).repo,
      projectTrusted: options.projectTrusted,
      config: research.config.effective,
      modelDefaults: research.config.pi_model_defaults,
      initialPrompt: prompt,
      systemInstructions: roleInstructions(role),
      sessionRef,
      refreshSource: pendingContext?.source,
      allowInterruptedSource: role === "researcher",
      parentRef:
        role === "worker" && worker!.parent_worker_id
          ? new PopulationReader(store, research.research_id).worker(
              worker!.parent_worker_id,
            ).session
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
          finalRecordsSignal,
        );
      },
      // The owning role receives its queries explicitly. Helper discovery may
      // load the framework extension, but parent tools must not depend on it.
      customTools: [...queries, ...tools],
      providerGate: scheduler.providerGate,
      continuationPrompt:
        role === "researcher"
          ? () =>
              researcherContinuationMessage(
                store.snapshot(research.research_id),
              )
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
        ...(role === "researcher" ? [notifications.extension] : []),
      ],
    });
    if (role === "researcher" || role === "worker") {
      const previousFinish = handle.session.agent.finishTurn;
      // Native stop boundary runs after every result in the tool batch is saved,
      // before another model request or queued follow-up is consumed.
      handle.session.agent.finishTurn = (turn, signal) =>
        refreshRequestId !== undefined || completionRecorded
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
    unsubscribe = handle.subscribe((event) => {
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
      if (!controller.signal.aborted) fatal = error;
    };
    if (role === "researcher")
      researcherInbox = new ResearcherInbox({
        handle,
        publisher: sessionPublisher,
        acknowledge: (messageIds) =>
          rpc(
            "acknowledge",
            { message_ids: messageIds },
            "ack:" + hash(JSON.stringify(messageIds)),
          ),
        isClosing: () => closing || refreshRequestId !== undefined,
        signal: controller.signal,
        onError: failPrompt,
      });
    const startPrompt = (message: string) => {
      firstTurnDone = false;
      promptWork = handle!
        .promptWhenReady(message, { streamingBehavior: "followUp" })
        .catch(failPrompt)
        .finally(() => {
          firstTurnDone = true;
          sessionPublisher!.changed();
        });
    };
    if (!completionRecorded) {
      const restarting =
        role === "researcher" && !!sessionRef && !pendingContext?.source;
      if (restarting) {
        // Record the pending batch before the one continuation input. If the
        // user pauses during report preparation, wait before completing startup.
        do {
          await waitBeforeRequest();
          await notifications.recordBeforeRequest(handle.manager);
          if (fatal) throw fatal;
        } while (!mayRequest());
        initialNotificationsRecorded = true;
      }
      const firstInput =
        role !== "reviewer" && sessionRef && !pendingContext?.source
          ? "Research has resumed. Continue the research."
          : handle.initialPrompt;
      startPrompt(firstInput);
    }
    while (!controller.signal.aborted) {
      if (fatal) throw fatal;
      if (
        role === "researcher" &&
        readRoleRuntime(store, research.research_id, "researcher")?.nonce !==
          actor.nonce
      )
        break;
      const mailbox = roleMailbox(role, worker?.worker_id);
      for (const item of mailbox
        ? store.pending(research.research_id, mailbox)
        : []) {
        if (inFlightCommands.has(item.id)) continue;
        if (item.method === "compact" && !mayRequest()) {
          store.finish(
            item.id,
            null,
            "Resume research before compacting",
            "research_paused",
          );
          continue;
        }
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
      if (refreshRequestId && firstTurnDone && handle.session.isIdle) {
        await promptWork;
        await Promise.all(maintenance);
        await researcherInbox!.drain();
        const continuation = await handle.refreshWhenIdle();
        options.onContextReset?.();
        await saveSession();
        await rpc(
          "refresh_completed",
          { refresh_request_id: refreshRequestId },
          refreshRequestId + ":complete",
        );
        refreshRequestId = undefined;
        startPrompt(continuation);
      }
      if (role === "researcher") {
        const pending = store.messages(research.research_id, true);
        if (mayRequest()) await researcherInbox!.deliver(pending);
        // Native inputs keep their queue/steer behavior. Framework notifications
        // deliver one complete batch at settlement or on an idle wake-up.
        if (firstTurnDone && pending.some((message) => message.kind !== "user"))
          void handle
            .runInScope(() =>
              notifications.wakeWhenIdle({
                get isIdle() {
                  return handle!.session.isIdle;
                },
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
    modelControl.dispose();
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
    // settled transcript independently of ordinary work cancellation.
    if ((interrupted || failed) && sessionPublisher)
      await cleanup(() => sessionPublisher!.flush(finalRecordsSignal));
    await Promise.allSettled([
      ...maintenance,
      activityReports,
      researcherInbox?.drain(),
    ]);
    unbind();
    // Keep the original failure when one exists; cleanup cannot mask it.
    if (!failed && cleanupErrors.length)
      throw new AggregateError(cleanupErrors, "Agent cleanup failed");
  }
}

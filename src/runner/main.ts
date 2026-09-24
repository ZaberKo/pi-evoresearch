import {
  researcherContextKey,
  type ResearcherContext,
} from "../supervisor/researcher-context.js";
import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  ModelRuntime,
  createBashToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Role, SessionRef } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store } from "../store/index.js";
import { Queries } from "../store/queries.js";
import type { Actor } from "../supervisor/service.js";
import { LLMScheduler } from "../llm/index.js";
import { createResearchSession } from "../pi/session.js";
import { bindRuntime, withRuntimeScope } from "../delegation/runtime-bridge.js";
import { AssistantActivity } from "../delegation/activity.js";
import { roleTools } from "./tools.js";
import { queryTools } from "../roles/query-tools.js";
import {
  researcherMemory,
  roleInstructions,
  roleTaskContext,
} from "../roles/prompts.js";
import { roleGuard, guardExtension } from "./guards.js";
import { guardedBashOperations, createEvaluationOperations } from "./shell.js";
import { createBackgroundExtension } from "../background/extension.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import type { ResearchSession } from "../pi/session.js";
import { request } from "./rpc.js";
import { git, readAt } from "../git.js";
import {
  inboxMessageIds,
  isWorkerResult,
  WorkerInbox,
} from "./worker-inbox.js";
import { errorMessage, id, processIdentity, sleep } from "../util.js";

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
  return withRuntimeScope(scope, () => runRoleInScope(options, scope));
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
    capability.target !== (worker?.worker_id ?? null)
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
      handle.session.abortCompaction();
      handle.session.abortBranchSummary();
      handle.session.abortBash();
      void handle.session.abort().catch(() => {});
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
  let closing = false;
  let completed = false;
  let refreshed = false;
  let firstTurnDone = false;
  const background = createBackgroundExtension({
    root: resolve(agentDir, "background-jobs"),
    ownerSignal: options.signal,
    guard: options.shellGuard,
    shellPath: () => handle?.session.settingsManager.getShellPath(),
    isClosing: () =>
      closing || controller.signal.aborted || fatal !== undefined,
    hasQueuedMessages: () => handle?.session.agent.hasQueuedMessages() ?? false,
    onError: (error) => {
      fatal = error;
    },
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
                shellPath: handle?.session.settingsManager.getShellPath(),
                onPhase: execution.phase,
                onExit: execution.exited,
                onTerminationError: execution.terminationError,
                onEvaluation: (run) =>
                  execution.evidence(
                    {
                      evaluation_id: run.evaluation_id,
                      run_number: run.run_number,
                      directory: run.output_directory,
                    },
                    run.log_path,
                  ),
              },
            );
            return operations.exec(input.command, input.cwd, {
              signal: execution.signal,
              timeout: input.timeout,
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
    onError: (error) => {
      fatal = error;
    },
  });
  const inFlightCommands = new Set<string>();
  const maintenance = new Set<Promise<unknown>>();
  let sessionDirty = true,
    lastLeaf: string | null = null,
    lastSessionHash = "";
  let promptWork: Promise<unknown> | undefined;
  let persistFinalSession:
    | ((force?: boolean, signal?: AbortSignal) => Promise<boolean>)
    | undefined;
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
      ? (createBashToolDefinition(cwd, {
          operations: guardedBashOperations(options.shellGuard, () =>
            handle?.session.settingsManager.getShellPath(),
          ),
        }) as unknown as ToolDefinition)
      : undefined;
    if (helperBash)
      helperBash.execute = async (id, input, signal, onUpdate, ctx) => {
        const scoped = createBashToolDefinition(ctx.cwd, {
          operations: guardedBashOperations(options.shellGuard!, () =>
            handle?.session.settingsManager.getShellPath(),
          ),
        }) as unknown as ToolDefinition;
        return scoped.execute(id, input, signal, onUpdate, ctx);
      };
    unbind = bindRuntime(scope, {
      get providers() {
        return runtime.getProviders().map(scheduler.providerGate);
      },
      queryTools: helperBash ? [...queries, helperBash] : queries,
      guard,
    });
    const tools = roleTools({
      role,
      research,
      worker,
      store,
      actor,
      activity,
      background,
      handle: () => handle!,
      rpc,
      shellGuard: options.shellGuard,
      cwd,
      isClosing: () => closing,
      onRefresh: () => {
        refreshed = true;
        closing = true;
      },
      onComplete: () => {
        completed = true;
        closing = true;
      },
    });
    let prompt = roleTaskContext(role, research, worker);
    if (role === "reviewer") {
      const diff = await git(worker!.worktree_path, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        worker!.parent_commit,
        "--",
      ]);
      const untracked = await git(worker!.worktree_path, [
        "ls-files",
        "--others",
        "--exclude-standard",
      ]);
      const reviews = store
        .reviews(research.research_id, worker!.worker_id)
        .filter((r) => r.candidate_commit === worker!.candidate_commit)
        .map((r) => `Review ${r.review_id}:\n\n${r.feedback}`)
        .join("\n\n---\n\n");
      prompt += `\n\nRead these new files as part of review:
${untracked || "None."}

Actual worktree implementation diff (including uncommitted tracked changes):
${diff || "None."}

Earlier review feedback at this HEAD. Working-tree contents may have changed; verify findings against the current files:
${reviews || "None."}`;
    }
    let sessionRef: SessionRef | null =
      role === "researcher"
        ? research.researcher_session
        : role === "worker"
          ? worker!.session
          : null;
    // A recorded complete result can be closed after recovery without re-running the experiment.
    if (role === "worker" && worker!.final_commit && worker!.result) {
      completed = true;
      closing = true;
      firstTurnDone = true;
    }
    const initialContext =
      role === "researcher"
        ? store.setting<ResearcherContext>(
            researcherContextKey(research.research_id),
          )
        : undefined;
    handle = await createResearchSession({
      role,
      cwd,
      configRoot: researchTask(research).repo,
      config: research.config.effective,
      modelDefaults: () => research.config.pi_model_defaults,
      onModelChange: async (model, thinking) => {
        sessionDirty = true;
        await rpc("model_changed", { model, thinking });
      },
      task: researchTask(research),
      initialPrompt: prompt,
      systemInstructions: roleInstructions(role),
      sessionRef,
      refreshSource: initialContext?.source,
      reloadNotice: initialContext?.notice,
      allowInterruptedSource:
        role === "researcher" && initialContext?.kind !== "refresh",
      parentRef:
        role === "worker" && worker!.parent_worker_id
          ? store.worker(research.research_id, worker!.parent_worker_id).session
          : undefined,
      researcherSessionSnapshot:
        role === "reviewer" ? worker!.researcher_session_snapshot : undefined,
      customTools: tools,
      providerGate: scheduler.providerGate,
      factsPrompt:
        role === "researcher"
          ? () => researcherMemory(store.snapshot(research.research_id))
          : undefined,
      modelRuntime: runtime,
      activity,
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
        refreshed || completed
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
    let persisted = false;
    try {
      await stat(handle.sessionRef().file_path);
      persisted = true;
    } catch {}
    await rpc("register", {
      context_request_id: !sessionRef ? initialContext?.request_id : undefined,
      session_id: handle.manager.getSessionId(),
      pid: process.pid,
      process_start: identity,
      session: persisted ? handle.sessionRef() : null,
      actual_model: handle.actualModel(),
      actual_thinking: handle.actualThinking(),
    });
    unsubscribe = handle.session.subscribe((event) => {
      if (
        [
          "message_start",
          "message_end",
          "entry_appended",
          "compaction_end",
          "agent_settled",
        ].includes(event.type)
      ) {
        sessionDirty = true;
      }
      if (event.type === "agent_settled") firstTurnDone = true;
      // agent_end can precede Pi's overflow compaction and retry. Only a fully
      // settled native run can establish that the role request finally failed.
      const settledError = settledRoleError(event, handle!.session);
      if (settledError) fatal = settledError;
    });
    const saveSession = async (force = false, signal = controller.signal) => {
      if (!handle) return false;
      if (!sessionDirty && !force) return lastSessionHash !== "";
      const leaf = handle.manager.getLeafId();
      if (!force && leaf === lastLeaf) {
        sessionDirty = false;
        return lastSessionHash !== "";
      }
      const ref = await durableSessionReference(handle.manager);
      if (!ref) return false;
      const fingerprint = ref.branch_hash;
      if (fingerprint === lastSessionHash) {
        sessionDirty = handle.manager.getLeafId() !== ref.leaf_id;
        return true;
      }
      await rpc("session", { session: ref }, id(), signal);
      lastLeaf = ref.leaf_id;
      lastSessionHash = fingerprint;
      sessionDirty = handle.manager.getLeafId() !== ref.leaf_id;
      return true;
    };
    persistFinalSession = saveSession;
    const failPrompt = (error: unknown) => {
      fatal = error;
    };
    const startPrompt = (message: string) => {
      firstTurnDone = false;
      promptWork = handle!
        .syncModel()
        .then(() => handle!.session.prompt(message))
        .catch(failPrompt)
        .finally(() => {
          firstTurnDone = true;
          sessionDirty = true;
        });
    };
    if (!completed)
      startPrompt(
        sessionRef
          ? "Resume from the recorded conversation. Reconcile the recorded task and execution evidence before repeating any tool action."
          : `Begin the current ${role} task. Follow the role boundary and persisted task above.`,
      );
    while (!controller.signal.aborted) {
      if (fatal) throw fatal;
      if (
        role === "researcher" &&
        store.setting<{ nonce: string }>(
          "runtime:" + research.research_id + ":researcher",
        )?.nonce !== actor.nonce
      )
        break;
      if (!closing && handle.session.isIdle && !handle.session.isCompacting)
        await handle.syncModel();
      await saveSession();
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
              sessionDirty = true;
              await saveSession(true);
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
        const seen = inboxMessageIds(handle.manager);
        for (const message of store.messages(research.research_id, true)) {
          if (seen.has(message.message_id)) {
            if (!(await saveSession(true))) continue;
            await rpc(
              "acknowledge",
              { message_ids: [message.message_id] },
              "ack:" + message.message_id,
            );
            queuedMessages.delete(message.message_id);
            continue;
          }
          // Refresh still acknowledges batches already recorded by this
          // session, but leaves every undelivered message for the successor.
          if (closing) continue;
          if (isWorkerResult(message)) continue;
          if (queuedMessages.has(message.message_id)) continue;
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
          sessionDirty = true;
        }
        // Busy roles consume reports at agent_before_settle. A result arriving
        // after settlement needs an explicit native wake-up. Process ordinary
        // inbox messages first so reports cannot jump ahead of queued input.
        if (firstTurnDone)
          void workerInbox.wakeWhenIdle(handle.session).catch(failPrompt);
      }
      const roleReady = () =>
        !background.hasWork() && activity.ready(handle!.session.isIdle);
      const settled = firstTurnDone && roleReady();
      if (role === "reviewer" && settled) {
        await handle.session.waitForIdle();
        await saveSession(true);
        if (!roleReady()) continue;
        const feedback = lastAssistant(handle.session);
        if (!feedback.trim())
          throw new Error("Reviewer ended without feedback.");
        await rpc(
          "review_result",
          {
            review_request_id: options.reviewRequestId,
            result: { feedback },
            session: handle.sessionRef(),
          },
          "review-feedback:" + options.reviewRequestId,
        );
        closing = true;
        break;
      }
      if (role === "worker" && settled) {
        if (completed) {
          await Promise.all(maintenance);
          await saveSession(true);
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
        throw new Error(
          "Worker ended without completing its assignment. Last response:\n" +
            lastAssistant(handle.session),
        );
      }
      if (refreshed && !handle.session.isStreaming) {
        await Promise.all(maintenance);
        await saveSession(true);
        break;
      }
      // Native plugin notifications may start another turn; no unconditional agent_end wake-up.
      await sleep(150);
    }
    if (controller.signal.aborted) await handle.session.abort();
    await promptWork;
    await saveSession(true);
  } catch (error) {
    if (!controller.signal.aborted) {
      try {
        await rpc("failed", {
          error: errorMessage(error),
          review_request_id: options.reviewRequestId,
        });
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
    try {
      await background.close();
      if (handle) await handle.dispose();
    } finally {
      try {
        // Stopping cancelled normal RPCs immediately. The Supervisor still
        // drains final records, so persist the settled native transcript using
        // a separate short deadline, including results emitted during abort.
        if (interrupted && persistFinalSession)
          await persistFinalSession(true, AbortSignal.timeout(1500));
      } finally {
        await Promise.allSettled(maintenance);
        unbind();
      }
    }
  }
}

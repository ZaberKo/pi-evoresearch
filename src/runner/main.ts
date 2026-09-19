import { experimentRelativePath } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
import { probeChildBridgeDiscovery } from "../delegation/capabilities.js";
import {
  AssistantActivity,
  activityExtension,
} from "../delegation/activity.js";
import { roleTools } from "./tools.js";
import { queryTools } from "../roles/query-tools.js";
import {
  facts,
  researcherMemory,
  roleInstructions,
  roleTaskContext,
} from "../roles/prompts.js";
import { roleGuard, guardExtension } from "./guards.js";
import { guardedBashOperations } from "./shell.js";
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
  bridgeEntry?: string;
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
    epoch: research.researcher_generation,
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
  ) =>
    request<T>(
      store,
      research.research_id,
      "supervisor",
      method,
      { actor, ...args },
      requestId,
      controller.signal,
    );
  let unbind: () => void = () => {};
  let unsubscribe: () => void = () => {};
  let fatal: unknown;
  let closing = false;
  let completed = false;
  let refreshed = false;
  let firstTurnDone = false;
  const activity = new AssistantActivity(() => handle?.manager);
  const queuedMessages = new Set<string>();
  const workerInbox = new WorkerInbox({
    pending: () => store.messages(research.research_id, true),
    seen: () => (handle ? inboxMessageIds(handle.manager) : new Set()),
    isClosing: () => closing,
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
      return message.text + "\n\nReport Markdown:\n" + report;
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
    role +
      (worker ? ":" + worker.worker_id : ":" + actor.epoch) +
      ":" +
      actor.nonce,
    controller.signal,
  );
  const bridgeEntry =
    options.bridgeEntry ??
    fileURLToPath(new URL("../../extensions/evoresearch.ts", import.meta.url));
  try {
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const bridge = await probeChildBridgeDiscovery(
      researchTask(research).repo,
      bridgeEntry,
      agentDir,
    );
    if (!bridge.available)
      throw new Error(
        bridge.reason ??
          "Research assistants cannot load the required runtime bridge.",
      );
    const dynamicWorker = () =>
      worker ? store.worker(research.research_id, worker.worker_id) : undefined;
    const guard = roleGuard(role, research, worker, true, {
      ownerSessionId: () => handle?.manager.getSessionId() ?? null,
      workerNow: dynamicWorker,
      activeHelpers: () => activity.count(),
      agentDir,
      configRoot: researchTask(research).repo,
      bridgeEntry,
      closing: () => closing,
    });
    const queries = queryTools(new Queries(store, research.research_id));
    unbind = bindRuntime(scope, {
      helperInstructions: (context) =>
        context.sessionManager.getSessionId() === handle?.manager.getSessionId()
          ? undefined
          : roleInstructions("subagent"),
      get providers() {
        return runtime.getProviders().map(scheduler.providerGate);
      },
      queryTools: options.shellGuard
        ? [
            ...queries,
            createBashToolDefinition(cwd, {
              operations: guardedBashOperations(options.shellGuard, () =>
                handle?.session.settingsManager.getShellPath(),
              ),
            }) as unknown as ToolDefinition,
          ]
        : queries,
      guard,
    });
    const tools = roleTools({
      role,
      research,
      worker,
      store,
      actor,
      activity,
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
    let sourceFacts: () => string;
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
      prompt += "\n\nRead these new files as part of review:\n" + untracked;
      prompt +=
        "\n\nActual worktree implementation diff (including uncommitted tracked changes):\n" +
        diff;
      prompt +=
        "\n\nExisting review feedback for this candidate:\n" +
        JSON.stringify(
          store
            .reviews(research.research_id, worker!.worker_id)
            .filter((r) => r.candidate_commit === worker!.candidate_commit)
            .map((r) => ({
              feedback: r.feedback,
            })),
        );
      sourceFacts = () => "";
    } else sourceFacts = () => facts(store.snapshot(research.research_id));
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
      initialPrompt:
        prompt +
        (role !== "worker"
          ? ""
          : "\n\nPersisted research facts:\n" + sourceFacts()),
      systemInstructions: roleInstructions(role),
      sessionRef,
      refreshSource:
        role === "researcher"
          ? store.setting<{ source: SessionRef | null }>(
              "researcher_refresh:" +
                research.research_id +
                ":" +
                research.researcher_generation,
            )?.source
          : undefined,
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
          : sourceFacts,
      modelRuntime: runtime,
      agentDir,
      extensionFactories: [
        guardExtension(guard),
        activityExtension(activity),
        ...(role === "researcher" ? [workerInbox.extension] : []),
      ],
    });
    if (role === "researcher") {
      const previousStop = handle.session.agent.shouldStopAfterTurn;
      // Native stop boundary runs after every result in the tool batch is saved,
      // before another model request or queued follow-up is consumed.
      handle.session.agent.shouldStopAfterTurn = (context, signal) =>
        refreshed || (previousStop?.(context, signal) ?? false);
    }
    options.onSession?.(handle);
    if (controller.signal.aborted) abort();
    // The bridge already contributes queries to the role and every discoverable child.
    for (const tool of [
      "Agent",
      "list_completed_workers",
      "get_worker",
      "get_result_frontier",
    ])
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
    const saveSession = async (force = false) => {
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
      await rpc("session", { session: ref });
      lastLeaf = ref.leaf_id;
      lastSessionHash = fingerprint;
      sessionDirty = handle.manager.getLeafId() !== ref.leaf_id;
      return true;
    };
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
          ? "Resume from the recorded conversation. Reconcile persisted research state before repeating any tool action."
          : "Begin the current " +
              role +
              " task. Follow the role boundary and persisted task above.",
      );
    while (!controller.signal.aborted) {
      if (fatal) throw fatal;
      const currentResearch = store.getResearch(research.research_id);
      if (
        role === "researcher" &&
        currentResearch.researcher_generation !== actor.epoch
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
          if (isWorkerResult(message)) {
            const notification = workerInbox.notification();
            if (notification)
              void handle
                .sendCustomMessage(notification, {
                  triggerTurn: true,
                  deliverAs: "followUp",
                })
                .catch(failPrompt);
            continue;
          }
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
      }
      const settled = activity.ready(firstTurnDone && handle.session.isIdle);
      if (role === "reviewer" && settled) {
        await handle.session.waitForIdle();
        await saveSession(true);
        if (!activity.ready(handle.session.isIdle)) continue;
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
          if (!activity.ready(handle.session.isIdle)) continue;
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
    closing = true;
    abort();
    options.onSession?.(undefined);
    unsubscribe();
    options.signal?.removeEventListener("abort", abort);
    try {
      if (handle) await handle.dispose();
    } finally {
      await Promise.allSettled(maintenance);
      unbind();
    }
  }
}

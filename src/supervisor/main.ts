import { AgentStorageError } from "./errors.js";
import {
  undeliveredLaunchReason,
  launchStatuses,
  mayHaveUndeliveredLaunch,
} from "./worker-launches.js";
import {
  OperationQueue,
  PENDING_OPERATION as PENDING,
} from "./operation-queue.js";
import type { ReviewerBackground } from "../pi/context.js";
import { WorktreeGc } from "./worktree-gc.js";
import { projectClaim } from "./project.js";
import { researchError } from "../research-error.js";
import { executionErrorText } from "../error-text.js";
import { isReviewActive, reviewerHistory } from "../domain/review.js";
import { researchTask } from "../task/index.js";
import { parseReviewResult } from "../roles/review.js";
import { readFile, mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Store, type Mutation } from "../store/index.js";
import { findDatabaseError } from "../store/errors.js";
import { ResearchService, type Actor } from "./service.js";
import { startServer } from "../server/index.js";
import { createWorktree, removeWorkerWorktree, safePath } from "../git.js";
import {
  atomicWrite,
  id,
  sleep,
  errorMessage,
  errorCode,
  fail,
  hash,
} from "../util.js";
import { processIdentity } from "../process/identity.js";
import {
  NONTERMINAL_WORKER_STATUSES,
  TERMINAL_WORKERS,
  type Role,
  type SessionRef,
  type Worker,
} from "../protocol/index.js";
import { modelRequestState } from "../llm/admission.js";
import { LLMCoordinator } from "../llm/coordinator.js";
import {
  assertClosedBranch,
  completeLaunchSnapshot,
  recordedLaunchResult,
} from "../pi/context.js";
import { readRecordedSessionAsync } from "../pi/session-records.js";
import type { Compact, Submit } from "../runner/rpc.js";
import type { RunnerOptions } from "../runner/main.js";
import { launchRoleProcess } from "../runner/process.js";
import type { RemoteSession } from "../runner/process-session.js";
import type { ResearchSession } from "../pi/session.js";
import {
  researchOwnerState,
  reconcileRoleCleanup,
  requireSupervisorCommandCleanup,
} from "./processes.js";
import { finishResearchRun, reconcileStoppedResearch } from "./recovery.js";
import { supervisorRunKey, type SupervisorRun } from "./run-record.js";
import {
  listRoleRuntimes,
  readRoleRuntime,
  reviewIdentity,
  readReviewerRuntime,
  workerReviewers,
  writeRoleRuntime,
  type RoleRuntime,
  type RoleRuntimeEntry,
} from "./role-runtime.js";
import {
  databaseGuardReport,
  discardGuardReceipt,
  type GuardCleanupResult,
} from "../resources/guard-report.js";
import { ProcessGuard } from "../resources/process-guard.js";
import { withCommandGuard } from "../resources/commands.js";

const dispatchStatuses = NONTERMINAL_WORKER_STATUSES.filter(
  (status) => status !== "cancelling",
);

// Closing an Agent forbids new work, but its current nonce still owns the
// outcomes and process records of work accepted before closure.
const FINAL_ROLE_OPERATIONS = new Set([
  "review_result",
  "close_worker",
  "failed",
  "session",
  "finish_evaluation",
  "evaluation_process",
  "cancel_evaluation_request",
]);
export interface SupervisorOptions {
  onReady?: () => void;
  prepare?: (mutation: Mutation) => void;
  projectTrusted?: boolean;
  shellGuard?: ProcessGuard;
  runRole?: (options: RunnerOptions) => Promise<void>;
}
interface LiveRole {
  compact?: Compact;
  target: string;
  controller: AbortController;
  promise: Promise<void>;
  session?: ResearchSession;
  remote?: RemoteSession;
  cleanup?: Promise<GuardCleanupResult>;
}
function needsExitCheck(runtime: RoleRuntime) {
  return (
    (runtime.role === "reviewer" && !runtime.done) ||
    (runtime.cleanup !== undefined && runtime.cleanup.status !== "confirmed")
  );
}

export class Supervisor {
  readonly service: ResearchService;
  private readonly llm: LLMCoordinator;
  private closing = false;
  private readonly cancelledEvaluations = new Map<string, Set<string>>();
  private reviewerContexts = new Map<string, ReviewerBackground>();
  readonly operations: OperationQueue;
  private completedLaunchSnapshots = new Set<string>();
  /** Updated by session publications; queued launches do not poll their JSONL. */
  private launchResults = new Map<string, "pending" | "succeeded" | "failed">();
  private roles = new Map<string, LiveRole>();
  private exitedTargets?: Set<string>;
  private retired = false;
  private guard?: ProcessGuard;
  private roleOperations = new Map<string, number>();
  private stopDeadline = Infinity;
  private stopReason: Exclude<
    NonNullable<SupervisorRun["exit"]>["reason"],
    "unclean_exit"
  > = "normal_exit";
  private supervisorFailure?: {
    error: unknown;
    operation: string;
    recorded: boolean;
  };
  private worktreeGc?: WorktreeGc;
  private guardDeadline?: NodeJS.Timeout;
  private guardClosing?: Promise<void>;
  private guardClosed = false;
  /** Native handles are used only by the injected test runner. */
  getSession(target = "researcher"): ResearchSession | undefined {
    return [...this.roles.values()].find((role) => {
      if (role.target === target) return true;
      const runtime = this.runtime(role.target);
      return (
        runtime?.role === "reviewer" &&
        target === "reviewer:" + runtime.worker_id
      );
    })?.session;
  }
  getRemoteSession(target = "researcher"): RemoteSession | undefined {
    return [...this.roles.values()].find((role) => {
      if (role.target === target) return true;
      const runtime = this.runtime(role.target);
      return (
        runtime?.role === "reviewer" &&
        target === "reviewer:" + runtime.worker_id
      );
    })?.remote;
  }
  stop(
    timeoutMs = 5000,
    reason?: Exclude<
      NonNullable<SupervisorRun["exit"]>["reason"],
      "unclean_exit"
    >,
  ): void {
    // An internal failure upgrades an existing user stop. Host teardown may
    // shorten its deadline, but must preserve the first fatal stop reason.
    if (
      reason === "supervisor_error" ||
      (this.stopReason !== "supervisor_error" &&
        (reason === "normal_exit" || (!this.closing && reason)))
    )
      this.stopReason = reason;
    this.closing = true;
    this.llm.suspend();
    this.reviewerContexts.clear();
    this.stopDeadline = Math.min(
      this.stopDeadline,
      performance.now() + timeoutMs,
    );
    for (const role of this.roles.values())
      role.controller.abort(
        new Error(
          this.stopReason === "user_stop"
            ? "Research stopped by user."
            : "Research Supervisor is shutting down.",
        ),
      );
    // A requested stop may still release clean checkouts after the roles exit.
    // Keep those Git commands under the same guard and original stop deadline.
    if (
      this.worktreeGc &&
      this.stopReason === "user_stop" &&
      !this.guardClosing &&
      performance.now() < this.stopDeadline
    ) {
      clearTimeout(this.guardDeadline);
      this.guardDeadline = setTimeout(
        () => this.closeGuard(),
        Math.max(0, this.stopDeadline - performance.now()),
      );
    } else this.closeGuard();
  }
  private closeGuard() {
    this.worktreeGc?.stop();
    clearTimeout(this.guardDeadline);
    if (!this.guardClosing && this.guard)
      this.guardClosing = this.guard
        .close()
        .catch(() => {})
        .finally(() => {
          this.guardClosed = true;
        });
  }
  private requireOpen() {
    if (this.closing) fail("Research is shutting down; no new work can start");
  }
  constructor(
    readonly store: Store,
    readonly researchId: string,
    private readonly options: SupervisorOptions = {},
  ) {
    this.llm = new LLMCoordinator(
      store.getResearch(researchId).config.effective.llm
        .max_concurrent_requests,
    );
    store.llmCounts = (id) =>
      id === researchId ? this.llm.counts() : undefined;
    this.service = new ResearchService(store, researchId, {
      onPause: () => this.llm.suspend(),
      beforeAdmission: () => this.requireOpen(),
      liveAgents: () =>
        [...this.roles].flatMap(([nonce, live]) => {
          if (live.controller.signal.aborted) return [];
          const runtime = this.runtime(live.target);
          return runtime?.nonce === nonce &&
            !runtime.done &&
            runtime.exited_at === null
            ? [
                {
                  role: runtime.role,
                  worker_id: runtime.worker_id,
                  review_id: runtime.request_id,
                },
              ]
            : [];
        }),
    });
    this.operations = new OperationQueue({
      dispatch: (requestId, method, args) =>
        this.dispatch(requestId, method, args),
      retired: () => this.retired,
      failed: (error) => this.supervisorFailed(error, "dispatch"),
    });
    store.waitingEvaluations = (id) =>
      id === researchId ? this.operations.waitingWorkers() : [];
  }
  private runtime(target: string) {
    return readRoleRuntime(this.store, this.researchId, target);
  }
  private save(target: string, value: RoleRuntime) {
    // Role operations can finish after Guard registration, exit or cleanup.
    // Preserve lifecycle fields from the current record for this launch.
    const current = this.runtime(target);
    if (current?.nonce === value.nonce)
      value = {
        ...value,
        exited_at: current.exited_at ?? value.exited_at,
        guard_pid: current.guard_pid,
        guard_start_identity: current.guard_start_identity,
        cleanup: current.cleanup,
      };
    writeRoleRuntime(this.store, this.researchId, target, value);
  }
  private researcherFailed(
    runtime: RoleRuntime,
    error: unknown,
    operation = "run",
  ) {
    this.store.mutate(this.researchId, "researcher_failed", (m) => {
      const current = this.runtime("researcher");
      if (current?.nonce !== runtime.nonce || m.research.status === "stopped")
        return {};
      this.service.lifecycle.researcherFailed(
        m,
        researchError("researcher", operation, error),
      );
      this.save("researcher", {
        ...current,
        done: true,
        error: current.error ?? errorMessage(error),
      });
      return {};
    });
  }

  /** Supervisor bookkeeping errors cannot leave a silently broken owner alive. */
  private supervisorFailed(error: unknown, operation: string): void {
    const failure = (this.supervisorFailure ??= {
      error,
      operation,
      recorded: false,
    });
    try {
      if (!failure.recorded) {
        this.store.mutate(this.researchId, "supervisor_error", (m) => {
          m.research.last_error = researchError(
            "supervisor",
            failure.operation,
            failure.error,
          );
          return {};
        });
        failure.recorded = true;
      }
    } catch {
      // The shutdown drain retries the first failure. A failed error write
      // must not replace it or escape an asynchronous dispatch callback.
    } finally {
      this.stop(5000, "supervisor_error");
    }
  }

  private forActor(actor: Actor, allowDone = false): RoleRuntimeEntry {
    // The channel identifies the target, never the authority. Read the current
    // launch again on every check, including after an asynchronous operation.
    let target = actor.nonce && this.roles.get(actor.nonce)?.target;
    if (!target) {
      // Final publications can outlive the process that submitted them.
      if (actor.role === "researcher") target = "researcher";
      else if (actor.role === "worker") target = actor.worker_id;
      else if (actor.worker_id)
        target = workerReviewers(
          this.store,
          this.researchId,
          actor.worker_id,
        ).find(({ runtime }) => runtime.nonce === actor.nonce)?.target;
    }
    const runtime = target && this.runtime(target);
    if (
      !actor.nonce ||
      !target ||
      !runtime ||
      runtime.role !== actor.role ||
      runtime.token !== actor.token ||
      runtime.nonce !== actor.nonce ||
      runtime.worker_id !== actor.worker_id ||
      (!allowDone && runtime.done)
    )
      fail("Runner capability or launch nonce is stale", "forbidden");
    return { target, runtime };
  }
  /** Check current task ownership by launch nonce. */
  private hasRoleTask(runtime: RoleRuntime): boolean {
    return this.roles.has(runtime.nonce);
  }
  private async launch(
    role: Role,
    workerId?: string,
    requestId?: string,
    reviewedVersion?: { commit: string },
  ) {
    this.requireOpen();
    const target =
      role === "researcher"
        ? "researcher"
        : role === "worker"
          ? workerId!
          : "review:" + requestId;
    const previous = this.runtime(target);
    if (previous && this.hasRoleTask(previous)) {
      return;
    }
    if (previous?.cleanup && previous.cleanup.status !== "confirmed")
      fail(
        "Previous Agent cleanup is not confirmed. Inspect its process cleanup error before restarting.",
        "cleanup_unconfirmed",
      );
    const token = this.store.issueToken(
      this.researchId,
      role,
      workerId ?? null,
    );
    if (role === "reviewer" && !reviewedVersion)
      fail(
        "Reviewer launch requires the worktree version captured at request_review()",
      );
    const runtime: RoleRuntime = {
      role,
      worker_id: workerId,
      request_id: requestId,
      nonce: id(),
      token,

      pid: null,
      start_identity: null,
      launched_at: Date.now(),
      exited_at: null,
      ...(!this.options.runRole
        ? { cleanup: { status: "pending" as const } }
        : {}),
      ...(role === "reviewer"
        ? {
            reviewed_commit: reviewedVersion!.commit,
          }
        : {}),
    };
    const controller = new AbortController();
    const identity = {
      role,
      researchId: this.researchId,
      workerId,
      reviewRequestId: requestId,
    };
    const requests = this.llm.bindRole(
      controller.signal,
      () => {
        this.requireOpen();
        return modelRequestState(this.store, identity) === "ready";
      },
      (id, method, args) => this.operations.submit(id, method, args),
    );
    const live: LiveRole = { target, controller, promise: Promise.resolve() };
    this.roles.set(runtime.nonce, live);
    this.save(target, runtime);
    if (this.options.runRole) {
      runtime.pid = process.pid;
      runtime.start_identity = await processIdentity(process.pid);
      this.save(target, runtime);
    }
    live.promise = Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted) return;
        const options = {
          ...identity,
          dbPath: this.store.path,
          nonce: runtime.nonce,
          token,
          agentDir: dirname(dirname(this.store.path)),
          projectTrusted: this.options.projectTrusted,
          reviewerContext:
            role === "reviewer"
              ? this.reviewerContexts.get(workerId!)
              : undefined,
        };
        const onReviewerContext = (context: ReviewerBackground) => {
          if (
            role === "reviewer" &&
            !this.closing &&
            !this.retired &&
            !TERMINAL_WORKERS.has(
              this.store.worker(this.researchId, workerId!).status,
            )
          )
            this.reviewerContexts.set(workerId!, context);
        };
        const submit: Submit = async (id, method, args) => {
          const actor = (args as { actor?: Actor })?.actor;
          if (
            actor?.nonce !== runtime.nonce ||
            actor.token !== token ||
            actor.role !== role ||
            actor.worker_id !== workerId
          )
            fail("Request does not belong to this Agent", "forbidden");
          return requests.submit(id, method, args);
        };
        if (this.options.runRole) {
          const compactRequests = new Map<string, string | undefined>();
          live.compact = async (id, instructions) => {
            compactRequests.set(id, instructions);
          };
          return this.options
            .runRole({
              submit,
              compactRequests,
              ...options,
              onReviewerContext,
              signal: controller.signal,
              shellGuard: this.guard ?? this.options.shellGuard,
              onSession: (session) => {
                live.session = session;
              },
            })
            .finally(() => compactRequests.clear());
        }
        const launched = await launchRoleProcess(options, {
          submit,
          onCompact: (send) => {
            live.compact = send;
          },
          onReviewerContext,
          directory: this.service.research().directory,
          cwd:
            role === "researcher"
              ? this.service.research().directory
              : this.store.worker(this.researchId, workerId!).worktree_path,
          signal: controller.signal,
          exited: (exitedAt) => {
            requests.close();
            if (this.store.closed) return;
            const current = this.runtime(target);
            if (current?.nonce === runtime.nonce)
              this.save(target, { ...current, exited_at: exitedAt });
          },
          cleanupStarted: (cleanup) => {
            live.cleanup = cleanup;
          },
          guardRegistered: (pid, identity) => {
            const current = this.runtime(target);
            if (current?.nonce === runtime.nonce)
              writeRoleRuntime(this.store, this.researchId, target, {
                ...current,
                guard_pid: pid,
                guard_start_identity: identity,
              });
          },
          registered: (pid, identity) => {
            runtime.pid = pid;
            runtime.start_identity = identity;
            this.save(target, {
              ...this.runtime(target)!,
              pid,
              start_identity: identity,
            });
          },
        });
        live.remote = launched.session;
        live.cleanup = launched.cleanup;
        await launched.done;
      })
      .catch(async (error) => {
        if (this.retired || this.closing) return;
        const current = this.runtime(target);
        if (!current || current.nonce !== runtime.nonce || current.done) return;
        const message = executionErrorText(error);
        if (
          workerId &&
          this.store.worker(this.researchId, workerId).status === "cancelling"
        )
          return;
        if (role === "reviewer") await this.endReview(target, current, message);
        else {
          if (role === "worker") {
            this.save(target, { ...current, done: true, error: message });
            this.service.workerProblem(
              workerId!,
              message,
              "failed",
              "worker",
              "run",
            );

            this.abortWorkerReviews(workerId!, message);
          } else this.researcherFailed(current, message);
        }
      })
      .finally(async () => {
        try {
          if (role === "worker" && !this.retired && !this.closing)
            this.abortWorkerReviews(workerId!, "Worker process ended");
          // Failure is recorded immediately; resource ownership remains reserved
          // while the independent guard finishes, even after the Agent has died.
          if (!this.options.runRole) {
            // If creation failed before a child/guard existed, there is no
            // independent cleanup to await. Later failures register the promise.
            const { cleanup, receipt } = live.cleanup
              ? await live.cleanup
              : { cleanup: { status: "confirmed" as const } };
            if (!this.retired) {
              const current = this.runtime(target);
              if (current?.nonce === runtime.nonce) {
                writeRoleRuntime(this.store, this.researchId, target, {
                  ...current,
                  cleanup,
                });
                discardGuardReceipt(receipt);
                if (cleanup.status === "unconfirmed")
                  this.store.mutate(
                    this.researchId,
                    "agent_cleanup_unconfirmed",
                    (m) => {
                      m.research.last_error = researchError(
                        "supervisor",
                        "cleanup",
                        cleanup.error ?? "Agent cleanup could not be confirmed",
                      );
                      return {
                        role,
                        worker_id: workerId,
                        error: cleanup.error,
                      };
                    },
                  );
              }
            }
          }
        } finally {
          requests.close();
          this.roles.delete(runtime.nonce);
          this.exitedTargets?.add(target);
          if (role === "worker") {
            this.cancelledEvaluations.delete(runtime.nonce);
            this.reviewerContexts.delete(workerId!);
            this.worktreeGc?.enqueue(workerId!);
          }
        }
      });
    // Ordinary role failures are handled above. An error in the Supervisor's
    // own recording/cleanup path must stop this owner rather than be swallowed.
    void live.promise.catch((error) => {
      if (!this.retired && !this.closing)
        this.supervisorFailed(error, "role_lifecycle");
    });
  }
  private abortWorkerReviews(workerId: string, reason: string): void {
    for (const { target, runtime } of workerReviewers(
      this.store,
      this.researchId,
      workerId,
    )) {
      if (runtime.done) continue;
      const message = "Review cancelled because its Worker exited: " + reason;
      this.roles.get(runtime.nonce)?.controller.abort(new Error(message));
      this.store.mutate(this.researchId, "review_interrupted", (m) => {
        const review = this.store
          .reviews(this.researchId, workerId)
          .find((entry) => entry.review_id === runtime.request_id);
        if (review && isReviewActive(review))
          this.store.saveReview(m, {
            ...review,
            status: "interrupted",
            finished_at: Date.now(),
            last_error: {
              source: "reviewer",
              operation: "worker_exit",
              message,
              occurred_at: new Date().toISOString(),
            },
          });
      });
      this.save(target, { ...runtime, done: true, error: message });
      if (runtime.request_id)
        this.operations.finish(
          runtime.request_id,
          null,
          message,
          "review_ended",
        );
    }
  }
  private authorized(actor: Actor, role: Role, workerId?: string) {
    this.service.verify(actor, [role]);
    if (workerId !== undefined && actor.worker_id !== workerId)
      fail("Worker capability does not match target", "forbidden");
  }
  private async validateSession(
    actor: Actor,
    session: SessionRef,
    closed = false,
  ) {
    if (
      !session ||
      typeof session.file_path !== "string" ||
      typeof session.session_id !== "string" ||
      !session.session_id ||
      (session.leaf_id !== null && typeof session.leaf_id !== "string")
    )
      fail("Invalid native session reference");
    const file = await safePath(
      join(dirname(dirname(this.store.path)), "sessions"),
      session.file_path,
    );
    const cwd =
      actor.role === "researcher"
        ? this.service.research().directory
        : this.store.worker(this.researchId, actor.worker_id!).worktree_path;
    const { manager, header } = await readRecordedSessionAsync(
      { ...session, file_path: file },
      cwd,
    );
    if (!header.cwd || (await realpath(header.cwd)) !== (await realpath(cwd)))
      fail("Native session belongs to another role or worktree");
    if (closed) {
      if (!session.leaf_id) fail("A closed native session leaf is required");
      assertClosedBranch(manager, session.leaf_id);
      if (actor.role === "worker") {
        const recorded = this.store.worker(
          this.researchId,
          actor.worker_id!,
        ).session;
        if (
          !recorded ||
          recorded.session_id !== session.session_id ||
          (recorded.leaf_id &&
            !manager
              .getBranch(session.leaf_id)
              .some((entry) => entry.id === recorded.leaf_id))
        )
          fail(
            "Final Worker context must descend from its recorded result session",
          );
      }
    }
  }
  private async session(
    actor: Actor,
    session: SessionRef,
    pid?: number,
    start?: string,
    initializationFailed = false,
  ) {
    this.forActor(actor, true);
    const target =
      actor.role === "researcher" ? "researcher" : actor.worker_id!;
    await this.validateSession(actor, session);
    this.store.mutate(this.researchId, "session_updated", (m) => {
      this.service.verify(actor, [actor.role]);
      const currentBinding = this.forActor(actor, true);
      this.store.registerSessionFile(this.researchId, session);
      if (actor.role === "researcher") {
        if (!initializationFailed) m.research.researcher_session = session;
        else m.usage_session = session;
      } else if (actor.role === "worker") {
        const w = this.store.worker(this.researchId, target);
        if (
          ["completed", "abandoned"].includes(w.status) &&
          JSON.stringify(w.session) !== JSON.stringify(session)
        )
          fail("Completed Worker context is immutable");
        w.session = session;
        this.store.saveWorker(m, w);
      }
      if (actor.role === "reviewer") {
        const review = this.store
          .reviews(this.researchId, actor.worker_id)
          .find((r) => r.review_id === currentBinding.runtime.request_id);
        if (review && review.status !== "completed")
          this.store.saveReview(m, { ...review, session });
      }
      this.save(currentBinding.target, {
        ...currentBinding.runtime,
        session,
        ...(pid ? { pid, start_identity: start ?? null } : {}),
      });
      return {};
    });
    if (actor.role === "researcher" && !initializationFailed)
      for (const worker of this.store.workers(this.researchId)) {
        if (
          worker.researcher_session_snapshot?.file_path === session.file_path
        ) {
          if (mayHaveUndeliveredLaunch(worker))
            this.observeLaunchResult(worker);
          this.finalizeResearcherSnapshot(worker.worker_id);
        }
      }
  }
  private observeLaunchResult(worker: Worker) {
    const recorded = this.launchResults.get(worker.worker_id);
    // Saved returns are immutable; publications only need to recheck pending calls.
    if (recorded && recorded !== "pending") return recorded;
    const source = worker.researcher_session_snapshot;
    if (!source) return "succeeded" as const;
    const state = recordedLaunchResult(
      source,
      this.service.research().directory,
      this.store.proposalRequest(this.researchId, worker.worker_id),
    );
    this.launchResults.set(worker.worker_id, state);
    return state;
  }
  private async withdrawLaunch(worker: Worker): Promise<void> {
    if (!(await this.closeWorkerProcesses(worker, undeliveredLaunchReason)))
      return;
    await removeWorkerWorktree(researchTask(this.service.research()), worker);
    this.service.failUndeliveredLaunch(worker.worker_id);
    this.launchResults.delete(worker.worker_id);
  }
  private async settleWorkerLaunches(sourceEnded: boolean): Promise<boolean> {
    let settled = true;
    for (const id of this.store.workerIds(this.researchId, launchStatuses)) {
      const previous = this.launchResults.get(id);
      if (previous === "succeeded" || (previous === "pending" && !sourceEnded))
        continue;
      const worker = this.store.worker(this.researchId, id);
      if (!mayHaveUndeliveredLaunch(worker)) continue;
      const result = this.observeLaunchResult(worker);
      if (result === "failed" || (sourceEnded && result === "pending")) {
        await this.withdrawLaunch(worker);
        if (
          mayHaveUndeliveredLaunch(
            this.store.worker(this.researchId, worker.worker_id),
          )
        )
          settled = false;
      }
    }
    return settled;
  }
  private finalizeResearcherSnapshot(workerId: string): boolean {
    const worker = this.store.worker(this.researchId, workerId);
    const initial = worker.researcher_session_snapshot;
    if (!initial || this.completedLaunchSnapshots.has(initial.branch_hash))
      return true;
    const complete = completeLaunchSnapshot(
      initial,
      this.service.research().directory,
      !!this.runtime("researcher")?.done &&
        !this.roleFinishing(this.runtime("researcher")!),
    );
    if (!complete) return false;
    this.completedLaunchSnapshots.add(complete.branch_hash);
    if (complete.leaf_id !== initial.leaf_id)
      this.store.mutate(
        this.researchId,
        "researcher_session_snapshot_completed",
        (m) => {
          const current = this.store.worker(this.researchId, workerId);
          if (
            current.researcher_session_snapshot?.branch_hash !==
            initial.branch_hash
          )
            return;
          this.store.saveWorker(m, {
            ...current,
            researcher_session_snapshot: complete,
          });
        },
      );
    return true;
  }
  private async requestReview(
    actor: Actor,
    requestId: string,
    reviewerId: unknown,
  ) {
    const workerId = actor.worker_id!;
    const target = "review:" + requestId;
    const prior = reviewIdentity(this.store, this.researchId, requestId);
    if (prior) {
      if (prior.workerId !== workerId)
        fail("Review request belongs to another Worker", "forbidden");
      // A retry may refer to an earlier round of a now-reused Reviewer.
      const existing = readReviewerRuntime(
        this.store,
        this.researchId,
        prior.reviewerId,
        target,
      );
      if (!existing || existing.done) {
        const receipt = this.store.reviewCompletionReceipt(
          this.researchId,
          requestId,
        );
        if (receipt) return receipt;
        fail(existing?.error ?? "Review already ended", "review_ended");
      }
      if (!this.roleFinishing(existing))
        await this.endReview(
          target,
          existing,
          "Reviewer exited before returning feedback; request a fresh review",
        );
      return PENDING;
    }
    const reviewers = () =>
      workerReviewers(this.store, this.researchId, workerId);
    const previousReviewers = reviewers();
    const previousCleanups = previousReviewers.filter(
      ({ runtime }) =>
        runtime.done &&
        runtime.cleanup &&
        runtime.cleanup.status !== "confirmed",
    );
    if (
      previousCleanups.some(
        ({ runtime }) => runtime.cleanup?.status === "unconfirmed",
      )
    )
      fail(
        "Previous Reviewer process cleanup is unconfirmed; inspect the research cleanup error before starting another review.",
        "cleanup_unconfirmed",
      );
    if (previousCleanups.length) return PENDING;
    const worker = this.store.worker(this.researchId, workerId);
    if (
      TERMINAL_WORKERS.has(worker.status) ||
      worker.final_commit !== null ||
      worker.status === "evaluating"
    )
      fail(
        "request_review cannot run while Worker status is " +
          worker.status +
          " or after a final result has been recorded. If an experiment is in progress, receive its final status through a completion notification or bash_job get before requesting review. Closed Workers cannot request another review.",
      );
    const pendingMessage =
      "Review already pending for this Worker. Wait for the existing request_review() call to return its feedback before requesting another review.";
    for (const { target, runtime } of previousReviewers.filter(
      ({ runtime }) => !runtime.done,
    )) {
      if (this.roleFinishing(runtime)) fail(pendingMessage);
      await this.endReview(
        target,
        runtime,
        "Previous Reviewer exited before feedback",
      );
    }
    if (!this.finalizeResearcherSnapshot(workerId)) return PENDING;
    const validated = await this.service.validateWorker(workerId);
    // Another request may have claimed this Worker while worktree files were read.
    if (reviewers().some(({ runtime }) => !runtime.done)) fail(pendingMessage);
    this.forActor(actor);
    const reuseId = reviewerId === "null" ? null : reviewerId;
    if (reuseId != null && (typeof reuseId !== "string" || !reuseId.trim()))
      fail("reviewer_id must be a Reviewer ID or null");
    const history =
      reuseId == null
        ? undefined
        : reviewerHistory(
            this.store.reviews(this.researchId, workerId),
            reuseId,
          );
    const earlier = history?.latest;
    if (history && (!history.session || !earlier || isReviewActive(earlier)))
      fail(
        "reviewer_id must identify an idle saved Reviewer with a completed review for this Worker. Omit reviewer_id to start a new review.",
      );
    // The prior round may already have returned its result while its native
    // session is still disposing. Never open the same JSONL with two writers.
    const priorRuntime = earlier && this.runtime("review:" + earlier.review_id);
    if (priorRuntime && this.roleFinishing(priorRuntime)) return PENDING;
    this.service.startReview(workerId, validated, requestId, reuseId ?? id());
    try {
      await this.launch("reviewer", workerId, requestId, validated);
    } catch (error) {
      if (this.closing) throw error;
      const message = executionErrorText(error);
      this.service.finishReviewError(requestId, message, "start");
      this.service.workerProblem(
        workerId,
        message,
        "running",
        "supervisor",
        "start_reviewer",
      );
      throw error;
    }
    return PENDING;
  }

  private async recordReviewResult(
    actor: Actor,
    requestId: string,
    binding: RoleRuntimeEntry,
    input: {
      review_request_id?: unknown;
      result?: unknown;
      session?: SessionRef;
    },
  ) {
    const reviewRequestId = input.review_request_id;
    if (
      typeof reviewRequestId !== "string" ||
      binding.runtime.request_id !== reviewRequestId
    )
      fail("Review capability does not match request", "forbidden");
    const result = parseReviewResult(input.result);
    const { session } = input;
    if (!session) fail("Reviewer final native session is required");
    await this.validateSession(actor, session);
    const accepted = await this.service.acceptReview(
      actor.worker_id!,
      {
        ...result,
        reviewed_commit: binding.runtime.reviewed_commit!,
        session,
      },
      requestId,
      reviewRequestId,
    );
    this.save(binding.target, {
      ...binding.runtime,
      session,
      done: true,
    });
    this.operations.finish(reviewRequestId, accepted);
    return {};
  }

  private async endReview(target: string, runtime: RoleRuntime, error: string) {
    const accepted = runtime.session
      ? this.store
          .reviews(this.researchId, runtime.worker_id)
          .find(
            (review) =>
              review.status === "completed" &&
              review.review_id === runtime.request_id &&
              review.session?.session_id === runtime.session!.session_id &&
              review.reviewed_commit === runtime.reviewed_commit,
          )
      : undefined;
    if (accepted) {
      const response = this.store.reviewCompletionReceipt(
        this.researchId,
        accepted.review_id,
      );
      if (!response) fail("Completed review is missing its command receipt");
      this.save(target, { ...runtime, done: true });
      this.operations.finish(runtime.request_id!, response);
      return;
    }
    this.service.finishReviewError(runtime.request_id!, error, "run");
    this.save(target, { ...runtime, done: true, error });
    const worker = this.store.worker(this.researchId, runtime.worker_id!);
    if (worker.status === "reviewing")
      this.service.workerProblem(
        worker.worker_id,
        error,
        "running",
        "reviewer",
        "run",
      );
    this.operations.finish(runtime.request_id!, null, error, "review_ended");
  }
  private cancelledRequests(nonce: string) {
    let requests = this.cancelledEvaluations.get(nonce);
    if (!requests) {
      requests = new Set<string>();
      this.cancelledEvaluations.set(nonce, requests);
    }
    return requests;
  }
  private async cancelEvaluationRequest(
    actor: Actor,
    beginId: unknown,
    requestId: string,
  ) {
    this.authorized(actor, "worker");
    if (typeof beginId !== "string" || !beginId)
      fail("Missing execution request ID");
    const pending = this.operations.get(beginId);
    const accepted = this.store.admittedEvaluation(this.researchId, beginId);
    if (pending) {
      if (pending.method !== "begin_evaluation")
        fail("Unknown execution request");
      const original = (pending.args as { actor: Actor }).actor;
      if (
        original.token !== actor.token ||
        original.nonce !== actor.nonce ||
        original.worker_id !== actor.worker_id
      )
        fail("Cannot cancel another runner execution request", "forbidden");
    }
    if (accepted && accepted.worker_id !== actor.worker_id)
      fail("Cannot cancel another runner execution request", "forbidden");
    // Admission may have already failed, leaving no work to cancel.
    if (!pending && !accepted)
      return { cancelled: true, begin_request_id: beginId };
    this.store.mutate(
      this.researchId,
      "evaluation_cancel_requested",
      () => ({ cancelled: true, begin_request_id: beginId }),
      requestId,
      hash(beginId),
    );
    this.cancelledRequests(actor.nonce!).add(beginId);
    this.operations.finish(
      beginId,
      null,
      "Execution request cancelled before shell start",
      "request_cancelled",
    );
    if (accepted) {
      const e = this.store.evaluation(this.researchId, accepted.evaluation_id);
      if (e.pid !== null)
        fail(
          "Execution process was already registered; cancel it through its runner",
        );
      if (["starting", "unknown"].includes(e.status))
        await this.service.finishEvaluation(
          e.evaluation_id,
          null,
          "Execution cancelled before shell start",
          requestId + ":finish",
          { never_started: true },
        );
    }
    return { cancelled: true, begin_request_id: beginId };
  }
  private async dispatch(
    requestId: string,
    method: string,
    a: any,
  ): Promise<unknown> {
    const nonce = a?.actor?.nonce;
    if (typeof nonce === "string")
      this.roleOperations.set(nonce, (this.roleOperations.get(nonce) ?? 0) + 1);
    try {
      return await this.dispatchOperation(requestId, method, a);
    } catch (error) {
      // SQLite failures stop the Supervisor in the operation queue. Other failed framework
      // writes close the owning Agent through the normal role-failure lifecycle.
      if (error instanceof AgentStorageError && !findDatabaseError(error)) {
        await this.dispatchOperation(requestId + ":storage-failed", "failed", {
          actor: a.actor,
          error: errorMessage(error),
        });
      }
      throw error;
    } finally {
      if (typeof nonce === "string") {
        const remaining = this.roleOperations.get(nonce)! - 1;
        if (remaining) this.roleOperations.set(nonce, remaining);
        else this.roleOperations.delete(nonce);
      }
    }
  }

  /** Keep role ownership until queued and executing calls have drained. */
  private roleFinishing(runtime: RoleRuntime): boolean {
    return (
      this.roles.has(runtime.nonce) ||
      this.roleOperations.has(runtime.nonce) ||
      this.operations.hasRole(runtime.nonce)
    );
  }
  private async dispatchOperation(
    requestId: string,
    method: string,
    a: any,
  ): Promise<unknown> {
    if (
      ["launch", "request_review", "begin_evaluation", "refresh"].includes(
        method,
      )
    )
      this.requireOpen();
    if (!a || typeof a !== "object") fail("Invalid runner operation");
    const actor = a.actor as Actor;
    if (!actor || !["researcher", "worker", "reviewer"].includes(actor.role))
      fail("Missing role capability", "forbidden");
    this.service.verify(actor, [actor.role]);
    const binding = this.forActor(actor, FINAL_ROLE_OPERATIONS.has(method));
    const workerId = actor.worker_id;
    if (
      workerId &&
      this.store.worker(this.researchId, workerId).status === "cancelling" &&
      ![
        "session",
        "failed",
        "finish_evaluation",
        "evaluation_process",
        "cancel_evaluation_request",
      ].includes(method)
    )
      fail("This Worker is being cancelled; no new work is accepted");
    switch (method) {
      case "register": {
        if (
          !Number.isSafeInteger(a.pid) ||
          a.pid <= 0 ||
          typeof a.process_start_identity !== "string" ||
          !a.process_start_identity ||
          (await processIdentity(a.pid)) !== a.process_start_identity
        )
          fail("Runner identity does not match a live process");
        this.service.verify(actor, [actor.role]);
        // Identity lookup yields: revalidate the nonce after it completes.
        const currentBinding = this.forActor(actor);
        if (
          a.pid !== currentBinding.runtime.pid ||
          !this.roles.has(currentBinding.runtime.nonce)
        )
          fail("Session was not launched by this research manager");
        if (
          currentBinding.runtime.pid !== null &&
          (currentBinding.runtime.pid !== a.pid ||
            (currentBinding.runtime.start_identity !== null &&
              currentBinding.runtime.start_identity !==
                a.process_start_identity))
        )
          fail("Runner already registered to a different process");
        this.save(currentBinding.target, {
          ...currentBinding.runtime,
          pid: a.pid,
          start_identity: a.process_start_identity,
        });
        if (a.session)
          await this.session(actor, a.session, a.pid, a.process_start_identity);
        this.store.mutate(
          this.researchId,
          "role_registered",
          (m) => {
            this.service.verify(actor, [actor.role]);
            this.forActor(actor);
            if (actor.role === "researcher")
              this.service.lifecycle.researcherReady(
                m,
                a.context_request_id,
                typeof a.session_id === "string" ? a.session_id : undefined,
              );
            return {};
          },
          requestId,
        );
        return {};
      }
      case "session":
        if (
          a.initialization_failed !== undefined &&
          a.initialization_failed !== true
        )
          fail("Invalid initialization diagnostic flag");
        await this.session(
          actor,
          a.session,
          undefined,
          undefined,
          a.initialization_failed === true,
        );
        return {};
      case "researcher_activity": {
        this.service.verify(actor, ["researcher"]);
        if (a.status !== "running" && a.status !== "idle")
          fail("Invalid Researcher activity status");
        const research = this.service.research();
        // Late settlement must not undo shutdown, failure or a context handoff.
        if (
          research.status === "stopped" ||
          !["idle", "running"].includes(research.researcher_status) ||
          research.researcher_status === a.status
        )
          return {};
        return this.store.mutate(
          this.researchId,
          "researcher_activity",
          (m) => {
            m.research.researcher_status = a.status;
            return {};
          },
        );
      }
      case "stop_worker": {
        this.requireOpen();
        this.authorized(actor, "researcher");
        if (typeof a.worker_id !== "string") fail("A Worker ID is required");
        this.service.requestWorkerStop(a.worker_id, a.reason, requestId);
        const worker = this.store.worker(this.researchId, a.worker_id);
        if (worker.status === "cancelling") await this.cancelWorker(worker);
        const current = this.store.worker(this.researchId, a.worker_id);
        return {
          worker_id: current.worker_id,
          status: current.status,
          message:
            current.status === "cancelling"
              ? "Cancellation requested. Capacity is released after shutdown is confirmed; a notification will follow."
              : current.final_commit && current.status === "running"
                ? "The Worker already recorded its report and is finishing; cancellation was not applied."
                : "Current Worker status: " + current.status,
        };
      }
      case "launch":
        this.authorized(actor, "researcher");
        if (a.researcher_session_snapshot)
          await this.validateSession(
            actor,
            a.researcher_session_snapshot,
            false,
          );
        return this.service.launch(
          a.parent_worker_id,
          a.assignment,
          a.description,
          a.researcher_session_snapshot,
          requestId,
          actor,
        );
      case "request_review":
        this.authorized(actor, "worker", a.worker_id ?? workerId);
        return this.requestReview(actor, requestId, a.reviewer_id);
      case "review_result":
        this.authorized(actor, "reviewer", workerId);
        return this.recordReviewResult(actor, requestId, binding, a);
      case "begin_evaluation": {
        this.authorized(actor, "worker", a.worker_id);
        // Validate both before queueing and at admission, after asynchronous Git checks.
        const cancelled = this.cancelledRequests(binding.runtime.nonce);
        const checkCancellation = () => {
          if (cancelled.has(requestId))
            fail(
              "Execution request cancelled before shell start",
              "request_cancelled",
            );
        };
        checkCancellation();
        if (
          !this.service.hasEvaluationCapacity() &&
          !this.store.hasReceipt(
            this.researchId,
            "evaluation_started",
            requestId,
          )
        )
          return PENDING;
        try {
          return await this.service.beginEvaluation(
            workerId!,
            a.command,
            requestId,
            () => {
              this.requireOpen();
              this.forActor(actor);
              checkCancellation();
            },
          );
        } catch (error) {
          // The limit can be lowered while worktree validation awaits I/O.
          if (errorCode(error) === "capacity_full") return PENDING;
          throw error;
        }
      }
      case "cancel_evaluation_request":
        this.authorized(actor, "worker", a.worker_id);
        return this.cancelEvaluationRequest(
          actor,
          a.begin_request_id,
          requestId,
        );
      case "evaluation_process":
        this.authorized(
          actor,
          "worker",
          this.store.evaluation(this.researchId, a.evaluation_id).worker_id,
        );
        if ((await processIdentity(a.pid)) !== a.process_start_identity)
          fail("Execution is not a live registered process");
        return this.service.evaluationProcess(
          a.evaluation_id,
          a.pid,
          a.process_start_identity,
        );
      case "finish_evaluation":
        this.authorized(
          actor,
          "worker",
          this.store.evaluation(this.researchId, a.evaluation_id).worker_id,
        );
        return this.service.finishEvaluation(
          a.evaluation_id,
          a.exit_code,
          a.error,
          requestId,
          a.proof,
        );
      case "complete":
        this.authorized(actor, "worker");
        await this.validateSession(actor, a.session);
        return this.service.complete(
          workerId!,
          a.report as string,
          a.session,
          requestId,
          a.status,
        );
      case "close_worker": {
        this.authorized(actor, "worker");
        await this.validateSession(actor, a.session, true);
        const result = this.service.closeWorker(
          workerId!,
          a.session,
          requestId,
        );
        this.save(binding.target, {
          ...binding.runtime,
          done: true,
          session: a.session,
        });
        return result;
      }
      case "refresh":
        this.authorized(actor, "researcher");
        return this.service.refresh(a.handoff as string, requestId, actor);
      case "refresh_completed":
        this.authorized(actor, "researcher");
        if (typeof a.refresh_request_id !== "string")
          fail("Missing refresh request ID");
        return this.service.completeRefresh(a.refresh_request_id);
      case "acknowledge":
        this.authorized(actor, "researcher");
        return this.service.acknowledge(a.message_ids, actor, requestId);
      case "api_error":
        return this.service.apiError(
          actor,
          String(a.error ?? "Model request failed after retries"),
          String(a.operation ?? "request"),
          binding.runtime.request_id,
        );
      case "failed": {
        if (
          workerId &&
          this.store.worker(this.researchId, workerId).status === "cancelling"
        )
          return {};
        // A repeated failure during cleanup must not cancel an accepted retry.
        if (binding.runtime.done) return {};
        const error = String(a.error ?? "Agent failed");
        if (actor.role === "researcher")
          this.researcherFailed(binding.runtime, error);
        else if (actor.role === "worker") {
          this.service.workerProblem(
            workerId!,
            error,
            "failed",
            "worker",
            "run",
            typeof a.last_response === "string" ? a.last_response : undefined,
          );
          this.abortWorkerReviews(workerId!, error);
        } else await this.endReview(binding.target, binding.runtime, error);
        if (actor.role !== "researcher")
          this.save(binding.target, {
            ...this.runtime(binding.target)!,
            done: true,
            error,
          });
        // Failure closes admission immediately. The process retains its
        // capability for final evidence/session reports while its existing
        // shutdown deadline prevents an unresponsive model transport hanging.
        this.roles.get(binding.runtime.nonce)?.controller.abort();
        return {};
      }
      default:
        fail("Unknown runner operation");
    }
  }
  private async cancelWorker(worker: Worker): Promise<void> {
    if (!(await this.closeWorkerProcesses(worker, worker.cancellation!.reason)))
      return;
    if (
      this.store.worker(this.researchId, worker.worker_id).status ===
      "cancelling"
    ) {
      this.service.finishWorkerStop(worker.worker_id);
      this.worktreeGc?.enqueue(worker.worker_id);
    }
  }
  private async closeWorkerProcesses(
    worker: Worker,
    reason: string,
  ): Promise<boolean> {
    const owned = workerReviewers(
      this.store,
      this.researchId,
      worker.worker_id,
    );
    const workerRuntime = this.runtime(worker.worker_id);
    if (workerRuntime)
      owned.push({ target: worker.worker_id, runtime: workerRuntime });
    const live = owned.flatMap(({ runtime }) => {
      const role = this.roles.get(runtime.nonce);
      return role ? [role] : [];
    });
    for (const role of live)
      role.controller.abort(new Error("Worker is closing: " + reason));
    // Each role's guard drains its own commands/helpers. Keep the slot until
    // role writers have exited and any formal execution is confirmed gone.
    if (owned.some(({ runtime }) => this.roleFinishing(runtime))) return false;
    for (const { runtime } of owned)
      if (
        runtime.guard_pid &&
        (await researchOwnerState({
          supervisor_pid: runtime.guard_pid,
          supervisor_start_identity: runtime.guard_start_identity ?? null,
        })) !== "stopped"
      )
        return false;
    if (
      owned.some(
        ({ runtime }) =>
          runtime.cleanup && runtime.cleanup.status !== "confirmed",
      )
    )
      return false;
    const executions = await this.service.reconcileExecutions(worker.worker_id);
    if (
      this.closing ||
      owned.some(({ runtime }) => this.roleFinishing(runtime)) ||
      executions.some((item) => item.state !== "exited")
    )
      return false;
    for (const review of this.store.reviews(
      this.researchId,
      worker.worker_id,
    )) {
      if (!isReviewActive(review)) continue;
      this.store.mutate(this.researchId, "review_interrupted", (m) => {
        this.store.saveReview(m, {
          ...review,
          status: "interrupted",
          finished_at: Date.now(),
          last_error: {
            source: "supervisor",
            operation: "cancel_worker",
            occurred_at: new Date().toISOString(),
            message: reason,
          },
        });
      });
    }
    for (const { target, runtime } of owned) {
      this.save(target, { ...runtime, done: true });
      if (runtime.role === "reviewer" && runtime.request_id)
        this.operations.finish(
          runtime.request_id,
          null,
          "Worker cancelled by the Researcher",
          "request_cancelled",
        );
    }
    return true;
  }
  // Discover outstanding work once on startup. After that, each process
  // exit adds its target. Only keep IDs and re-read the current launch.
  private pendingExits(): RoleRuntimeEntry[] {
    if (!this.exitedTargets) {
      this.exitedTargets = new Set();
      for (const { target, runtime } of listRoleRuntimes(
        this.store,
        this.researchId,
      )) {
        if (needsExitCheck(runtime)) this.exitedTargets.add(target);
      }
    }
    const pending: RoleRuntimeEntry[] = [];
    for (const target of this.exitedTargets) {
      const runtime = this.runtime(target);
      if (!runtime || !needsExitCheck(runtime) || this.hasRoleTask(runtime))
        this.exitedTargets.delete(target);
      else pending.push({ target, runtime });
    }
    return pending;
  }

  private async schedule() {
    if (this.closing) return;
    const pending = this.pendingExits();
    if (pending.length)
      await reconcileRoleCleanup(
        this.store,
        this.researchId,
        new Set(this.roles.keys()),
        pending,
      );
    if (this.closing) return;
    const researcher = this.runtime("researcher");
    const research = this.service.research();
    const live = researcher && !researcher.done && this.hasRoleTask(researcher);
    const researcherFinishing = researcher && this.roleFinishing(researcher);
    const cleanupBlocked =
      researcher?.cleanup && researcher.cleanup.status !== "confirmed";
    // No successor may resume the conversation before undelivered launches
    // from the departed writer have been settled.
    const launchesSettled = await this.settleWorkerLaunches(
      !live && !researcherFinishing && !cleanupBlocked,
    );
    if (
      !live &&
      !researcherFinishing &&
      cleanupBlocked &&
      research.researcher_status !== "failed"
    ) {
      this.researcherFailed(
        researcher!,
        researcher?.cleanup?.error ??
          "Previous Researcher process cleanup is not confirmed; retry after resolving the cleanup error.",
        "cleanup",
      );
    }
    if (
      !live &&
      !researcherFinishing &&
      researcher &&
      !researcher.done &&
      research.researcher_status !== "failed"
    ) {
      this.researcherFailed(
        researcher,
        "Researcher stopped without completing its lifecycle. Inspect its saved session before retrying.",
      );
    }
    if (
      !live &&
      !researcherFinishing &&
      launchesSettled &&
      !["failed", "stopped"].includes(this.service.research().researcher_status)
    )
      await this.launch("researcher");
    for (const id of this.store.workerIds(this.researchId, ["cancelling"])) {
      const worker = this.store.worker(this.researchId, id);
      if (worker.status === "cancelling") await this.cancelWorker(worker);
    }
    for (const { target, runtime } of this.pendingExits()) {
      if (
        runtime.role !== "reviewer" ||
        runtime.done ||
        this.roleFinishing(runtime)
      )
        continue;
      if (
        this.store.worker(this.researchId, runtime.worker_id!).status !==
        "cancelling"
      )
        await this.endReview(
          target,
          runtime,
          "Reviewer exited before returning feedback",
        );
    }
    for (const id of this.store.workerIds(this.researchId, dispatchStatuses)) {
      const runtime = this.runtime(id);
      if (runtime && this.roleFinishing(runtime)) {
        continue;
      }
      const worker = this.store.worker(this.researchId, id);
      if (TERMINAL_WORKERS.has(worker.status) || worker.status === "cancelling")
        continue;
      if (worker.status === "queued") {
        const launch =
          this.launchResults.get(worker.worker_id) ??
          this.observeLaunchResult(worker);
        if (launch !== "succeeded") continue;
        try {
          await createWorktree(researchTask(research), worker);
          await mkdir(worker.experiment_path, {
            recursive: true,
          });
          const assignment = worker.assignment.file_path;
          try {
            if (
              (await readFile(assignment, "utf8")) !== worker.assignment.content
            )
              fail(
                "Existing assignment file differs from the accepted assignment",
              );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
              await atomicWrite(assignment, worker.assignment.content);
            else throw error;
          }
          if (
            this.store.worker(this.researchId, worker.worker_id).status !==
            "queued"
          )
            continue;
          this.service.markWorkerStarted(worker.worker_id);
          await this.launch("worker", worker.worker_id);
        } catch (error) {
          if (!this.closing)
            this.service.workerProblem(
              worker.worker_id,
              executionErrorText(error),
              "failed",
              "supervisor",
              "start_worker",
            );
          this.worktreeGc?.enqueue(worker.worker_id);
        }
      } else {
        const uncertain = this.store
          .evaluations(this.researchId, worker.worker_id)
          .some((e) => ["starting", "running", "unknown"].includes(e.status));
        this.service.workerProblem(
          worker.worker_id,
          uncertain
            ? "Worker exited while execution status is uncertain. Execution evidence is preserved. Check whether the experiment process is still running. If uncertain, ask the user to verify it before retrying."
            : "Worker exited before closing its result; its native session is preserved.",
          "interrupted",
          "supervisor",
          "check_worker_exit",
        );
        this.worktreeGc?.enqueue(worker.worker_id);
      }
    }
  }
  async run() {
    this.requireOpen();
    const instance = id();
    const identity = await processIdentity(process.pid);
    this.requireOpen();
    const report = {
      ...databaseGuardReport(
        this.store.path,
        "supervisor",
        this.researchId,
        instance,
      ),
      owner: { pid: process.pid, start_identity: identity },
    };
    this.guard = this.options.shellGuard ?? new ProcessGuard({ report });
    try {
      await withCommandGuard(this.guard, () =>
        this.runWithGuard(instance, identity),
      );
    } finally {
      // Startup can fail before the ownership transaction or HTTP server exists.
      // The temporary guard still owns any Git process started during those reads.
      this.stop();
      if (!this.retired) {
        await this.guardClosing;
        // Startup failed before publishing this guard. There is no run record
        // that can consume its receipt later.
        if (
          !this.store.supervisorRun(supervisorRunKey(this.researchId, instance))
        )
          discardGuardReceipt({ path: report.path, temporary: true });
      }
    }
  }
  private async runWithGuard(instance: string, identity: string | null) {
    await reconcileStoppedResearch(this.store, this.researchId);
    const guardPid = this.options.shellGuard ? undefined : this.guard!.pid;
    const guardIdentity = guardPid ? await processIdentity(guardPid) : null;
    if (!this.options.shellGuard && !guardPid)
      fail("Supervisor command guard did not start");
    const claimProject = await projectClaim(this.store, this.researchId);
    const observed = this.service.research();
    let occupied = false;
    if (observed.supervisor_pid) {
      const actual = await processIdentity(observed.supervisor_pid);
      if (actual !== null && observed.supervisor_start_identity !== null)
        occupied = actual === observed.supervisor_start_identity;
      else {
        try {
          process.kill(observed.supervisor_pid, 0);
          occupied = true;
        } catch (error) {
          occupied = (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      }
    }
    this.store.mutate(this.researchId, "supervisor_started", (m) => {
      if (
        m.research.supervisor_pid !== observed.supervisor_pid ||
        m.research.supervisor_start_identity !==
          observed.supervisor_start_identity ||
        m.research.supervisor_instance_id !== observed.supervisor_instance_id
      )
        fail(
          "Another Supervisor claimed this research; run /evoresearch start again",
        );
      if (occupied) fail("This research is already owned by a live Supervisor");
      if (this.closing) fail("Research manager was closed before startup");
      requireSupervisorCommandCleanup(this.store, this.researchId);
      claimProject();
      this.options.prepare?.(m);
      if (m.research.status === "stopped")
        m.research.status =
          m.research.pause_reason === null ? "running" : "paused";
      if (
        m.research.supervisor_instance_id === null &&
        m.research.researcher_status === "stopped"
      )
        m.research.researcher_status = "starting";
      this.store.saveSupervisorRun(
        supervisorRunKey(this.researchId, instance),
        {
          started_at: Date.now(),
          ...(guardPid
            ? {
                guard: {
                  pid: guardPid,
                  start_identity: guardIdentity,
                  cleanup: { status: "pending" as const },
                },
              }
            : {}),
        } satisfies SupervisorRun,
      );
      m.research.supervisor_instance_id = instance;
      m.research.supervisor_pid = process.pid;
      m.research.supervisor_start_identity = identity;
      m.research.supervisor_url = null;
      m.research.last_error = null;
      return {};
    });
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let runFailed = false;
    let runError: unknown;
    try {
      this.requireOpen();
      await this.service.reconcileExecutions();
      this.requireOpen();
      server = await startServer(this.store, this.service, {
        host: "127.0.0.1",
        port: 0,
        apiOnly: true,
        compact: async (id, instructions) => {
          const runtime = this.runtime("researcher");
          const send = runtime && this.roles.get(runtime.nonce)?.compact;
          if (!send) fail("Researcher is unavailable", "conflict");
          await send(id, instructions);
        },
        onStop: () => this.stop(5000, "user_stop"),
        isStopping: () => this.closing,
        getSession: (target) => this.getSession(target)?.session,
        getRemoteSession: (target) => this.getRemoteSession(target),
        getSessions: () =>
          [...this.roles.values()].flatMap((role) =>
            role.session ? [role.session.session] : [],
          ),
      });
      this.requireOpen();
      this.store.mutate(this.researchId, "supervisor_listening", (m) => {
        m.research.supervisor_url = server!.address;
        return {};
      });
      const research = this.service.research();
      if (research.config.effective.worktree_gc?.enabled)
        this.worktreeGc = new WorktreeGc(this.store, research);
      this.options.onReady?.();
      let lastSchedule = 0;
      while (!this.closing) {
        this.operations.pump();
        if (Date.now() - lastSchedule > 500) {
          lastSchedule = Date.now();
          await this.schedule();
          await this.service.reconcileExecutions();
          if (!this.closing)
            await this.worktreeGc?.collect((runtime) =>
              this.roleFinishing(runtime),
            );
        }
        await sleep(75);
      }
    } catch (error) {
      runFailed = true;
      runError = error;
      const databaseError = findDatabaseError(error);
      if (!this.closing || this.supervisorFailure || databaseError)
        this.supervisorFailed(databaseError ?? error, "run");
      throw error;
    } finally {
      this.stop();
      try {
        const retryFailureRecord = () => {
          if (this.supervisorFailure && !this.supervisorFailure.recorded)
            this.supervisorFailed(
              this.supervisorFailure.error,
              this.supervisorFailure.operation,
            );
        };
        // Abort roles together, but keep accepting their final records while
        // they drain. No dispatch or evaluation is admitted during this window.
        while (
          (this.roles.size ||
            this.operations.size ||
            this.operations.pendingCount ||
            (this.supervisorFailure && !this.supervisorFailure.recorded) ||
            !this.guardClosed) &&
          ((!this.options.runRole && this.roles.size > 0) ||
            this.stopReason === "user_stop" ||
            performance.now() < this.stopDeadline)
        ) {
          this.operations.pump();
          retryFailureRecord();
          if (
            !this.guardClosing &&
            !this.roles.size &&
            !this.operations.size &&
            !this.operations.pendingCount
          ) {
            try {
              await this.worktreeGc?.collect(
                (runtime) => this.roleFinishing(runtime),
                true,
              );
            } catch (error) {
              // A failed queue read must not bypass the shutdown transaction.
              this.supervisorFailed(error, "worktree_gc");
            } finally {
              this.closeGuard();
            }
          }
          await sleep(10);
        }
        // A transient error write can fail after the original deadline expires.
        // Make one final synchronous attempt without extending the drain wait.
        retryFailureRecord();
        try {
          await finishResearchRun(
            this.store,
            this.researchId,
            instance,
            this.stopReason,
          );
        } catch (error) {
          // Release a stopped manager without claiming its records are complete.
          // The absent closed marker lets the next command retry reconciliation.
          this.store.mutate(
            this.researchId,
            "supervisor_shutdown_failed",
            (m) => {
              if (m.research.supervisor_instance_id !== instance) return;
              m.research.last_error = researchError(
                "supervisor",
                "shutdown",
                error,
              );
              m.research.supervisor_url = null;
              m.research.supervisor_pid = null;
              m.research.supervisor_start_identity = null;
            },
          );
          if (runFailed)
            throw new Error(
              errorMessage(runError) +
                "\n\nSupervisor shutdown failed: " +
                errorMessage(error),
              { cause: runError },
            );
          throw error;
        }
      } finally {
        this.closeGuard();
        this.retired = true;
        this.operations.close();
        this.store.waitingEvaluations = undefined;
        this.store.llmCounts = undefined;
        if (server) {
          server.server.closeAllConnections();
          await server.close();
        }
      }
    }
  }
}

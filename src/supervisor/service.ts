import { AgentStorageError } from "./errors.js";
import { PendingRunChanges, workerBranchHead } from "../evaluation/worktree.js";
import { archiveRunOutputs } from "../evaluation/run-archive.js";
import { ResearchLifecycle, type LiveAgent } from "./research-lifecycle.js";
import { PopulationReader } from "../store/population.js";
import { workersAwaitingCleanup, readRoleRuntime } from "./role-runtime.js";
import { validateLfsIntegrity } from "../evaluation/tooling.js";
import {
  experimentRelativePath,
  workerPaths,
  runPaths,
} from "../worker-paths.js";
import {
  validateWorkerState,
  implementationReview,
  type ValidationPhase,
} from "../evaluation/validation.js";
import { researchTask } from "../task/index.js";
import { readMetrics } from "../evaluation/metrics.js";
import { aggregateResult } from "../evaluation/result.js";
import { selectResultRuns } from "../evaluation/run-selection.js";
import { validateArchivedRunMetrics } from "../evaluation/run-measurements.js";
import { saveWorkerRecords } from "../evaluation/worker-records.js";
import {
  retainedRuns,
  validateRetainedRunLogs,
} from "../evaluation/run-files.js";
import { parseReviewResult } from "../roles/review.js";
import { workerUpdate } from "../roles/prompts.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Research,
  Worker,
  WorkerError,
  InboxMessage,
  SessionRef,
  Review,
  Evaluation,
  Metrics,
  ExperimentResult,
  CompletionRecord,
  TaskLimits,
} from "../protocol/index.js";
import {
  NONTERMINAL_WORKER_STATUSES,
  TERMINAL_WORKERS,
} from "../protocol/index.js";
import { Store, type Mutation } from "../store/index.js";
import {
  deliveryNotice,
  workerReason,
  failureResponse,
} from "../roles/worker-output.js";
import { executionErrorText } from "../error-text.js";
import { id, hash, fail, atomicWrite } from "../util.js";
import { safePath, head, git } from "../git.js";
import {
  executionProcessState,
  inspectProcessGroup,
} from "../resources/process-group.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "../domain/research.js";
import { isReviewActive } from "../domain/review.js";
import { researchError } from "../research-error.js";
import { rollbackWorkerLaunch } from "./worker-launches.js";
export interface Actor {
  role: "researcher" | "worker" | "reviewer";
  worker_id?: string;

  token: string;
  nonce?: string;
}
const unsettledStatuses: Evaluation["status"][] = [
  "starting",
  "running",
  "unknown",
];
function evaluationCapacityLimit(limits: TaskLimits): number | null {
  return limits.max_parallel_evaluations ?? limits.max_concurrent_workers;
}
function executionError(message: string | null, explanation: string): string {
  // A later process probe must not replace the failure which prompted it.
  if (!message) return explanation;
  return message === explanation || message.endsWith("\n" + explanation)
    ? message
    : message + "\n" + explanation;
}

async function runRecoveryAdvice(
  worker: Worker,
  run: Evaluation,
  launchHead: string | undefined,
  failure: unknown,
) {
  // Validation stops at the first error. Recheck the branch and HEAD before
  // suggesting cleanup, even when changes were detected on the right commit.
  if (
    !(failure instanceof PendingRunChanges) ||
    !launchHead ||
    failure.commit !== launchHead ||
    (await workerBranchHead(worker).catch(() => null)) !== launchHead
  )
    return "Preserve the files until you can verify the branch, launch commit and saved runs. Resolve the validation error before retrying.";
  return [
    "Read the log and inspect git status --short, git diff HEAD and git diff --cached.",
    `To retry the approved version, undo this attempt's staged changes. Restore tracked files changed by this attempt to HEAD. Remove only files and directories this attempt created that you no longer need, such as execution.log in run-${run.run_number}.`,
    "Once the worktree is clean, correct the command and use the next allocated run directory. No new review is needed for the unchanged version.",
    "If you make a manual commit, even just to keep failed outputs, call request_review() before measuring that commit. Earlier measurements do not count toward the new version.",
  ].join("\n");
}

export interface ResearchServiceOptions {
  inspectProcess?: typeof inspectProcessGroup;
  /** Recheck owner shutdown in the same transaction that admits new work. */
  beforeAdmission?: () => void;
  liveAgents?: () => readonly LiveAgent[];
  onPause?: () => void;
  onLaunch?: (workerId: string, source: SessionRef, requestId: string) => void;
}
export class ResearchService {
  readonly lifecycle: ResearchLifecycle;
  readonly inspectProcess: typeof inspectProcessGroup;
  // A live execution freeze, not persisted research history. Recovery only
  // reconciles existing output commits and never resumes interrupted runs.
  private readonly evaluationHeads = new Map<string, string>();
  constructor(
    readonly store: Store,
    readonly researchId: string,
    private readonly options: ResearchServiceOptions = {},
  ) {
    this.inspectProcess = options.inspectProcess ?? inspectProcessGroup;
    this.lifecycle = new ResearchLifecycle(
      store,
      researchId,
      (m, text, kind) => this.notify(m, text, kind),
      options.liveAgents,
      options.onPause,
    );
  }
  private requireAdmission(research: Research): void {
    this.options.beforeAdmission?.();
    this.requireNotStopped(research);
  }
  /** Terminal status does not release a slot while its commands/reviews drain. */
  reservedWorkerIds(): Set<string> {
    const ids = new Set(
      this.store.workerIds(this.researchId, NONTERMINAL_WORKER_STATUSES),
    );
    for (const id of workersAwaitingCleanup(this.store, this.researchId))
      ids.add(id);
    return ids;
  }
  /** An uncertain outcome remains history after its Worker and guards stop. */
  private reservedEvaluationCount(): number {
    const runs = this.store.evaluations(
      this.researchId,
      undefined,
      unsettledStatuses,
    );
    if (!runs.length) return 0;
    const workerIds = this.reservedWorkerIds();
    return runs.filter((run) => workerIds.has(run.worker_id)).length;
  }
  async reconcileExecutions(workerId?: string) {
    const owner = this.research();
    if (isResearchStopped(owner)) return [];
    const inspected = await Promise.all(
      this.store
        .evaluations(this.researchId, workerId, unsettledStatuses)
        .map(async (evaluation) => ({
          evaluation,
          state: await executionProcessState(
            evaluation,
            false,
            this.inspectProcess,
          ),
        })),
    );
    for (const { evaluation, state } of inspected)
      if (state === "exited" && evaluation.status !== "unknown")
        this.store.mutate(this.researchId, "execution_reconciled", (m) => {
          if (
            isResearchStopped(m.research) ||
            m.research.supervisor_instance_id !== owner.supervisor_instance_id
          )
            return {};
          const current = this.store.evaluation(
            this.researchId,
            evaluation.evaluation_id,
          );
          if (
            current.pid !== evaluation.pid ||
            current.process_start_identity !== evaluation.process_start_identity
          )
            return {};
          if (["starting", "running"].includes(current.status)) {
            current.status = "unknown";
            current.error = executionError(
              current.error,
              "Execution process has exited; verify durable outcome evidence before accepting a result",
            );
            this.store.saveEvaluation(m, current);
          }
          return {};
        });
    return inspected.map(({ evaluation, state }) => ({
      evaluation_id: evaluation.evaluation_id,
      state,
    }));
  }
  research() {
    return this.store.getResearch(this.researchId);
  }
  private requireNotStopped(research: Research) {
    if (isResearchStopped(research))
      fail(
        "This research has stopped and is read-only. Use /evoresearch start to begin a new research.",
        "research_stopped",
      );
  }
  private notify(
    m: Mutation,
    text: string,
    kind: string,
    workerId: string | null = null,
    mode: "queue" | "steer" = "queue",
  ) {
    const msg: InboxMessage = {
      message_id: id(),
      research_id: this.researchId,
      role: "researcher",
      worker_id: workerId,
      kind,
      text,
      mode,
      created_at: Date.now(),
      acknowledged_at: null,
    };
    this.store.saveMessage(m, msg);
    return msg;
  }
  agentCleanupUnconfirmed(
    role: Actor["role"],
    workerId: string | undefined,
    error?: string,
  ) {
    this.store.mutate(this.researchId, "agent_cleanup_unconfirmed", (m) => {
      m.research.last_error = researchError(
        "supervisor",
        "cleanup",
        error ?? "Agent cleanup could not be confirmed",
      );
      if (workerId) {
        const target = role === "reviewer" ? "Reviewer for Worker" : "Worker";
        this.notify(
          m,
          `Could not confirm process cleanup for ${target} ${workerId}. The Worker slot stays reserved until cleanup is confirmed. If this persists, ask the user to check the Supervisor error.`,
          "cleanup_unconfirmed",
          workerId,
        );
      }
      return { role, worker_id: workerId, error };
    });
  }
  workerProblem(
    workerId: string,
    error: string,
    status: "failed" | "interrupted" | "running",
    source: WorkerError["source"],
    operation: string,
    lastResponse?: string,
  ) {
    return this.store.mutate(this.researchId, "worker_problem", (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (TERMINAL_WORKERS.has(worker.status) || worker.status === "cancelling")
        return {};
      const response = failureResponse(lastResponse);
      worker.status = status;
      worker.last_error = {
        source,
        operation,
        occurred_at: new Date().toISOString(),
        message: error + response.full,
      };
      this.store.saveWorker(m, worker);
      this.notify(
        m,
        workerUpdate(
          worker,
          status === "running"
            ? "is still running after a review failure"
            : status,
          `Stage: ${operation}`,
          workerReason(error) + response.preview,
        ),
        "worker_problem",
        workerId,
      );
      return {};
    });
  }
  /** A model failure keeps the role and its accepted work alive for resume. */
  apiError(actor: Actor, error: string, operation: string, reviewId?: string) {
    this.verify(actor, [actor.role]);
    return this.store.mutate(this.researchId, "agent_api_error", (m) => {
      this.requireNotStopped(m.research);
      if (actor.role === "researcher") {
        if (m.research.researcher_status === "api_error") return {};
        if (["failed", "stopped"].includes(m.research.researcher_status))
          fail("The Researcher has already ended", "researcher_unavailable");
        this.lifecycle.researcherApiError(
          m,
          researchError("researcher", operation, new Error(error)),
        );
        return {};
      }
      const worker = this.store.worker(this.researchId, actor.worker_id!);
      if (TERMINAL_WORKERS.has(worker.status) || worker.status === "cancelling")
        return {};
      const lastError: WorkerError = {
        source: actor.role,
        operation,
        message: error,
        occurred_at: new Date().toISOString(),
      };
      let outcome: string;
      if (actor.role === "reviewer") {
        const review = this.store
          .reviews(this.researchId, worker.worker_id)
          .find((review) => review.review_id === reviewId);
        if (!review || !isReviewActive(review))
          fail("This review has already ended", "review_ended");
        if (review.status === "api_error") return {};
        this.store.saveReview(m, {
          ...review,
          status: "api_error",
          last_error: lastError,
          finished_at: null,
        });
        // The Worker is still waiting for this same request_review result.
        if (worker.status !== "api_error") worker.last_error = lastError;
        outcome = `is waiting for Reviewer ${review.reviewer_id}, whose model request failed`;
      } else {
        if (worker.status === "api_error") return {};
        worker.status = "api_error";
        worker.last_error = lastError;
        outcome = "is waiting after a model request failed";
      }
      this.store.saveWorker(m, worker);
      this.notify(
        m,
        workerUpdate(
          worker,
          outcome,
          "The Worker still occupies its slot. The original conversation and accepted background tasks are preserved. The user can pause and resume the research to retry the request.",
          workerReason(error),
        ),
        "worker_problem",
        worker.worker_id,
      );
      return {};
    });
  }
  requestWorkerStop(workerId: string, reason: string, requestId: string) {
    if (typeof reason !== "string" || !reason.trim() || reason.length > 8000)
      fail("Provide a nonempty cancellation reason of at most 8000 characters");
    return this.store.mutate(
      this.researchId,
      "worker_cancel_requested",
      (m) => {
        const worker = this.store.worker(this.researchId, workerId);
        // A recorded completion owns the closing phase; do not overwrite its result.
        if (
          TERMINAL_WORKERS.has(worker.status) ||
          worker.final_commit ||
          worker.status === "cancelling"
        )
          return {
            worker_id: workerId,
            status: worker.status,
            cancellation_requested: worker.status === "cancelling",
          };
        worker.status = "cancelling";
        worker.cancellation = { reason, requested_at: Date.now() };
        this.store.saveWorker(m, worker);
        return {
          worker_id: workerId,
          status: worker.status,
          cancellation_requested: true,
        };
      },
      requestId,
      hash(JSON.stringify({ workerId, reason })),
    );
  }
  finishWorkerStop(workerId: string) {
    return this.store.mutate(this.researchId, "worker_cancelled", (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (worker.status !== "cancelling") return {};
      worker.status = "cancelled";
      this.store.saveWorker(m, worker);
      this.notify(
        m,
        workerUpdate(
          worker,
          "cancelled by the Researcher",
          `Reason: ${worker.cancellation!.reason}`,
        ),
        "worker_cancelled",
        workerId,
      );
      return {};
    });
  }
  verify(actor: Actor, roles: Actor["role"][]): void {
    const cap = this.store.capability(actor.token);
    if (
      !cap ||
      cap.research_id !== this.researchId ||
      cap.role !== actor.role ||
      !roles.includes(actor.role) ||
      cap.worker_id !== (actor.worker_id ?? null)
    )
      fail("Unauthorized role", "forbidden");
    if (actor.role === "researcher") {
      const runtime = readRoleRuntime(
        this.store,
        this.researchId,
        "researcher",
      );
      if (
        runtime &&
        (runtime.token !== actor.token || runtime.nonce !== actor.nonce)
      )
        fail("Researcher runtime is stale", "forbidden");
    }
  }
  /** New Researcher work must recheck closure at its commit boundary. */
  private requireResearcherWork(actor: Actor, research: Research): void {
    this.verify(actor, ["researcher"]);
    const runtime = readRoleRuntime(this.store, this.researchId, "researcher");
    if (
      runtime?.done ||
      !["running", "idle"].includes(research.researcher_status)
    )
      fail(
        "This Researcher is closing or unavailable; no new work is accepted.",
        "researcher_unavailable",
      );
  }
  async launch(
    parentId: string | null,
    assignment: string,
    description: string,
    researcherSessionSnapshot: SessionRef | null,
    requestId: string,
    actor: Actor,
  ) {
    this.verify(actor, ["researcher"]);
    if (parentId === "null")
      fail(
        'parent_worker_id is the string "null". For the baseline, pass JSON null without quotes: "parent_worker_id": null. The string "null" is not a Worker ID.',
      );
    if (parentId !== null && typeof parentId !== "string")
      fail(
        'parent_worker_id is required: pass JSON null (not the string "null") for the baseline, or an existing completed Worker ID.',
      );
    const fingerprint = hash(
      JSON.stringify({ parentId, assignment, description }),
    );
    const previous = this.store.replay<{ worker_id: string; status: string }>(
      this.researchId,
      "proposal_accepted",
      requestId,
      fingerprint,
    );
    if (previous) {
      if (
        this.store.hasReceipt(
          this.researchId,
          "worker_launch_failed",
          "launch-failed:" + previous.result.worker_id,
        )
      )
        fail(
          "This launch was withdrawn because its successful return was not saved. Submit a new proposal if it is still needed.",
          "launch_failed",
        );
      return previous;
    }
    const research = this.research();
    if (
      typeof assignment !== "string" ||
      !assignment.trim() ||
      assignment.length > 200000
    )
      fail("Assignment must be nonempty Markdown of at most 200000 characters");
    if (
      typeof description !== "string" ||
      !description.trim() ||
      description.length > 500
    )
      fail(
        "description must be a nonempty brief proposal description of at most 500 characters",
      );
    let parentCommit = research.baseline.commit;
    if (parentId !== null) {
      const parent = new PopulationReader(this.store, this.researchId).worker(
        parentId,
      );
      if (
        parent.status !== "completed" ||
        !parent.final_commit ||
        !parent.session
      )
        fail(
          "Parent " +
            parentId +
            " must have a completed result and saved history; current status: " +
            parent.status +
            ". Inspect get_worker, choose a completed parent, or use null for baseline.",
        );
      try {
        parentCommit = (
          await git(researchTask(research).repo, [
            "rev-parse",
            "--verify",
            "refs/heads/" + parent.branch + "^{commit}",
          ])
        ).trim();
      } catch {
        fail(
          "Parent branch " +
            parent.branch +
            " is missing. Choose another completed parent, or ask the user to restore this branch at commit " +
            parent.final_commit +
            ". Do not modify the repository yourself.",
        );
      }
      // Check the branch still represents the completed delivery. Additional empty
      // commits are harmless, but inheritance stays pinned to final_commit.
      const [completedTree, currentTree] = await Promise.all([
        git(researchTask(research).repo, [
          "rev-parse",
          parent.final_commit + "^{tree}",
        ]),
        git(researchTask(research).repo, [
          "rev-parse",
          parentCommit + "^{tree}",
        ]),
      ]);
      if (completedTree !== currentTree)
        fail(
          "Parent branch " +
            parent.branch +
            " changed after completion; its current code no longer matches the measured result. Choose another parent or report this to the user; do not restore or modify the branch yourself.",
        );
      parentCommit = parent.final_commit;
    }
    const workerId = id();
    const accepted = this.store.mutate(
      this.researchId,
      "proposal_accepted",
      (m) => {
        this.requireAdmission(m.research);
        this.requireResearcherWork(actor, m.research);
        const l = m.research.limits;
        const now = Date.now();
        if (
          (l.max_proposals !== null &&
            m.research.worker_launches >= l.max_proposals) ||
          (l.max_walltime !== null &&
            now - m.research.created_at >= l.max_walltime * 1000)
        )
          fail(
            "Research budget exhausted. No proposal was accepted. Wait for the user to update limits and resume; do not retry unchanged.",
            "budget_exhausted",
          );
        if (
          l.max_concurrent_workers !== null &&
          this.reservedWorkerIds().size >= l.max_concurrent_workers
        )
          fail(
            "Worker capacity full (max_concurrent_workers=" +
              research.limits.max_concurrent_workers +
              "). No proposal was accepted. A slot stays occupied until its Worker and process cleanup finish. End your turn to wait for Worker notifications.",
            "capacity_full",
          );
        const paths = workerPaths(m.research.directory, workerId);
        const worker: Worker = {
          worker_id: workerId,
          research_id: this.researchId,
          parent_worker_id: parentId,
          parent_commit: parentCommit,
          status: "queued",
          description,
          assignment: {
            file_path: paths.assignment,
            content: assignment,
          },
          worktree_path: paths.worktree_path,
          branch: paths.branch,
          experiment_path: paths.experiment_path,
          created_at: now,
          finished_at: null,

          final_commit: null,
          report: null,
          result: null,
          session: null,
          researcher_session_snapshot: researcherSessionSnapshot,
          last_error: null,
        };
        this.store.saveWorker(m, worker);
        m.research.worker_launches++;
        const budgetReached =
          l.max_proposals !== null &&
          m.research.worker_launches >= l.max_proposals;
        return {
          worker_id: workerId,
          status: "accepted",
          ...(budgetReached
            ? {
                notice:
                  "This Worker uses the last available proposal. No further Workers can be launched under the current max_proposals limit; existing Workers continue normally.",
              }
            : {}),
        };
      },
      requestId,
      fingerprint,
    );
    if (!accepted.duplicate && researcherSessionSnapshot)
      this.options.onLaunch?.(workerId, researcherSessionSnapshot, requestId);
    return accepted;
  }
  pause(requestId?: string) {
    return this.lifecycle.pause(requestId);
  }
  failUndeliveredLaunch(workerId: string) {
    return this.store.mutate(
      this.researchId,
      "worker_launch_failed",
      (m) => {
        return rollbackWorkerLaunch(
          this.store,
          m,
          this.store.worker(this.researchId, workerId),
        );
      },
      "launch-failed:" + workerId,
    );
  }
  resume(requestId?: string, task?: import("../protocol/index.js").TaskSpec) {
    return this.lifecycle.resume(requestId, task);
  }
  message(text: string, mode: "queue" | "steer", requestId: string) {
    if (!text.trim()) fail("Message is empty");
    return this.store.mutate(
      this.researchId,
      "user_message",
      (m) => {
        this.requireNotStopped(m.research);
        if (!canAcceptResearcherInput(m.research))
          fail(
            "Researcher input is unavailable while research is paused or the Researcher cannot continue. Resolve any reported error and run /evoresearch resume before sending another message.",
            "researcher_unavailable",
          );
        return {
          message_id: this.notify(m, text, "user", null, mode).message_id,
        };
      },
      requestId,
      hash(JSON.stringify({ text, mode })),
    );
  }
  acknowledge(messageIds: string[], actor: Actor, requestId: string) {
    this.verify(actor, ["researcher"]);
    for (const messageId of messageIds)
      this.store.mutate(
        this.researchId,
        "message_acknowledged",
        (m) => {
          this.verify(actor, ["researcher"]);
          const message = this.store.message(this.researchId, messageId);
          if (message && !message.acknowledged_at)
            this.store.saveMessage(m, {
              ...message,
              acknowledged_at: Date.now(),
            });
          return {};
        },
        requestId + ":" + messageId,
      );
    return {};
  }
  markWorkerStarted(workerId: string) {
    return this.store.mutate(this.researchId, "worker_started", (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (worker.status !== "queued")
        fail("Only a queued Worker can be started");
      const updated: Worker = { ...worker, status: "running" };
      this.store.saveWorker(m, updated);
      return updated;
    });
  }
  async validateWorker(workerId: string, phase: ValidationPhase = "review") {
    return validateWorkerState(
      researchTask(this.research()),
      this.store.worker(this.researchId, workerId),
      this.store.evaluations(this.researchId, workerId),
      phase,
    );
  }

  startReview(
    workerId: string,
    validated: { commit: string },
    reviewId: string,
    reviewerId: string,
  ) {
    return this.store.mutate(this.researchId, "review_started", (m) => {
      this.requireAdmission(m.research);
      const worker = this.store.worker(this.researchId, workerId);
      if (
        TERMINAL_WORKERS.has(worker.status) ||
        worker.status === "cancelling" ||
        worker.final_commit !== null ||
        worker.status === "evaluating" ||
        this.store
          .evaluations(this.researchId, workerId)
          .some((e) => unsettledStatuses.includes(e.status)) ||
        this.store.reviews(this.researchId, workerId).some(isReviewActive)
      )
        fail(
          "request_review cannot start while Worker status is " +
            worker.status +
            " or another review/experiment remains active",
        );
      this.store.saveReview(m, {
        review_id: reviewId,
        reviewer_id: reviewerId,
        decision: null,
        research_id: this.researchId,
        worker_id: workerId,
        reviewed_commit: validated.commit,
        status: "running",
        feedback: "",
        session: null,
        created_at: Date.now(),
        finished_at: null,
        last_error: null,
      });
      this.store.saveWorker(m, {
        ...worker,
        status: worker.status === "api_error" ? "api_error" : "reviewing",
      });
      return {};
    });
  }
  finishReviewError(reviewId: string, message: string, operation: string) {
    this.store.mutate(this.researchId, "review_failed", (m) => {
      const review = this.store
        .reviews(this.researchId)
        .find((r) => r.review_id === reviewId);
      if (!review || !isReviewActive(review)) return;
      this.store.saveReview(m, {
        ...review,
        status: "failed",
        finished_at: Date.now(),
        last_error: {
          source: "reviewer",
          operation,
          message,
          occurred_at: new Date().toISOString(),
        },
      });
    });
  }
  async acceptReview(
    workerId: string,
    result: Pick<
      Review,
      "reviewed_commit" | "decision" | "feedback" | "session"
    >,
    requestId: string,
    reviewId: string,
  ) {
    result = { ...result, ...parseReviewResult(result) };
    const fingerprint = hash(
      JSON.stringify({
        workerId,
        reviewId,
        reviewed_commit: result.reviewed_commit,
        feedback: result.feedback,
        decision: result.decision,
      }),
    );
    const previous = this.store.replay<Review>(
      this.researchId,
      "implementation_reviewed",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const current = await this.validateWorker(workerId);
    if (current.commit !== result.reviewed_commit)
      fail(
        "Implementation changed during review: the worktree no longer matches the frozen implementation (files were added, modified or removed while the Reviewer worked). Run `git status`, remove stray files or commit intended changes, then call request_review() again.",
      );
    return this.store.mutate(
      this.researchId,
      "implementation_reviewed",
      (m) => {
        const w = this.store.worker(this.researchId, workerId);
        if (
          !["reviewing", "api_error"].includes(w.status) ||
          w.final_commit !== null
        )
          fail("Worker is not awaiting implementation review");
        const pending = this.store
          .reviews(this.researchId, workerId)
          .find((r) => r.review_id === reviewId);
        if (
          !pending ||
          !isReviewActive(pending) ||
          pending.reviewed_commit !== result.reviewed_commit
        )
          fail("Review is not running for this commit");
        const review: Review = {
          ...pending,
          ...result,
          status: "completed",
          finished_at: Date.now(),
          last_error: null,
        };
        this.store.saveReview(m, review);
        if (w.status !== "api_error") w.status = "running";
        this.store.saveWorker(m, w);
        return review;
      },
      requestId,
      fingerprint,
    );
  }
  hasEvaluationCapacity(): boolean {
    const limit = evaluationCapacityLimit(this.research().limits);
    return limit === null || this.reservedEvaluationCount() < limit;
  }
  async beginEvaluation(
    workerId: string,
    command: string,
    requestId: string,
    beforeAccept?: () => void,
  ) {
    const fingerprint = hash(JSON.stringify({ workerId, command }));
    const previous = this.store.replay<Evaluation>(
      this.researchId,
      "evaluation_started",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    if (
      typeof command !== "string" ||
      !command.trim() ||
      command.includes("\0")
    )
      fail("Full experiment command is empty or invalid");
    const validated = await this.validateWorker(workerId, "execution");
    const reviews = this.store.reviews(this.researchId, workerId);
    const reviewFingerprint = hash(JSON.stringify(reviews));
    const approval = await implementationReview(
      this.store.worker(this.researchId, workerId),
      validated.commit,
      this.store.evaluations(this.researchId, workerId),
      reviews,
    );
    if (
      (await head(
        this.store.worker(this.researchId, workerId).worktree_path,
      )) !== validated.commit
    )
      fail(
        "Worker HEAD changed during experiment admission; retry after finishing Git operations",
      );
    const accepted = this.store.mutate(
      this.researchId,
      "evaluation_started",
      (m) => {
        this.requireAdmission(m.research);
        beforeAccept?.();
        const w = this.store.worker(this.researchId, workerId);
        if (
          TERMINAL_WORKERS.has(w.status) ||
          w.status === "cancelling" ||
          w.final_commit !== null
        )
          fail("Worker no longer active");
        if (
          w.status === "reviewing" ||
          this.store.reviews(this.researchId, workerId).some(isReviewActive)
        )
          fail("Wait for the current implementation review to finish");
        if (approval?.decision !== "approved")
          fail(
            "Formal experiments require approval of this implementation. Commit implementation changes and call request_review() before running them.",
          );
        if (
          hash(
            JSON.stringify(this.store.reviews(this.researchId, workerId)),
          ) !== reviewFingerprint
        )
          fail("Review changed during experiment admission; retry the request");
        const runs = this.store.evaluations(this.researchId, workerId);
        if (runs.some((run) => unsettledStatuses.includes(run.status)))
          fail(
            "This Worker already has an unfinished experiment. Use bash_job to check it and wait for its final status.",
          );
        const evaluationLimit = evaluationCapacityLimit(m.research.limits);
        if (
          evaluationLimit !== null &&
          this.reservedEvaluationCount() >= evaluationLimit
        )
          fail("Execution capacity full", "capacity_full");
        const runNumber =
          runs.reduce((max, e) => Math.max(max, e.run_number), 0) + 1;
        const paths = runPaths(w.experiment_path, runNumber);
        const evaluation: Evaluation = {
          evaluation_id: id(),
          research_id: this.researchId,
          worker_id: workerId,
          run_number: runNumber,
          output_directory: paths.output_directory,
          code_commit: approval.reviewed_commit,
          output_commit: null,
          archive_error: null,
          command,
          status: "starting",
          created_at: Date.now(),
          finished_at: null,
          pid: null,
          process_start_identity: null,
          exit_code: null,
          metrics: null,
          log_path: paths.log_path,
          error: null,
        };
        this.store.saveEvaluation(m, evaluation);
        if (w.status !== "api_error") w.status = "evaluating";
        this.store.saveWorker(m, w);
        return evaluation;
      },
      requestId,
      fingerprint,
    );
    this.evaluationHeads.set(accepted.result.evaluation_id, validated.commit);
    return accepted;
  }
  evaluationProcess(evalId: string, pid: number, start: string) {
    return this.store.mutate(this.researchId, "evaluation_process", (m) => {
      const e = this.store.evaluation(this.researchId, evalId);
      if (
        e.status === "running" &&
        e.pid === pid &&
        e.process_start_identity === start
      )
        return e;
      if (e.status !== "starting") fail("Execution was already started");
      if (!Number.isSafeInteger(pid) || pid <= 0 || !start)
        fail("Invalid execution process identity");
      Object.assign(e, {
        pid,
        process_start_identity: start,
        status: "running",
      });
      this.store.saveEvaluation(m, e);
      return e;
    });
  }
  async finishEvaluation(
    evalId: string,
    exitCode: number | null,
    error: string | null,
    requestId: string,
    proof?: { never_started: true },
  ) {
    const finishedAt = Date.now();
    const fingerprint = hash(
      JSON.stringify({
        evalId,
        exitCode,
        error,
        never_started: proof?.never_started ?? false,
      }),
    );
    const previous = this.store.replay<Evaluation>(
      this.researchId,
      "evaluation_finished",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const owner = this.research();
    this.requireNotStopped(owner);
    // Shutdown can complete while process or run-file reads await I/O. A final
    // outcome belongs only to the instance that began this validation.
    const requireOwner = (research: Research) => {
      this.requireNotStopped(research);
      if (research.supervisor_instance_id !== owner.supervisor_instance_id)
        fail("Research instance changed while verifying execution outcome");
    };
    const evaluation = this.store.evaluation(this.researchId, evalId);
    if (!unsettledStatuses.includes(evaluation.status))
      fail("Execution is already final");
    const worker = this.store.worker(this.researchId, evaluation.worker_id);
    const launchHead = this.evaluationHeads.get(evalId);
    let metrics: Metrics | null = null;
    if (proof?.never_started && exitCode === 0)
      fail("An execution that never started cannot succeed");
    const releaseState = await executionProcessState(
      evaluation,
      proof?.never_started === true,
      this.inspectProcess,
    );
    if (releaseState !== "exited")
      return this.store.mutate(
        this.researchId,
        "evaluation_finished",
        (m) => {
          requireOwner(m.research);
          const e = this.store.evaluation(this.researchId, evalId);
          if (!unsettledStatuses.includes(e.status))
            fail("Execution is already final");
          e.status = "unknown";
          e.error = executionError(
            error ?? e.error,
            "Cannot confirm execution process exit; execution remains unresolved",
          );
          this.store.saveEvaluation(m, e);
          return e;
        },
        requestId,
        fingerprint,
      );
    let archiveError: string | null = null;
    // Saving outputs is independent of whether the measurement succeeded.
    // A workspace violation leaves all files untouched for the Worker to repair.
    let workspaceValid = true;
    const runs = this.store.evaluations(this.researchId, worker.worker_id);
    try {
      if (!launchHead)
        fail(
          "The original execution context is no longer available. Preserve the outputs; this interrupted run cannot be accepted as a successful measurement.",
        );
      const c = await validateWorkerState(
        researchTask(owner),
        worker,
        runs,
        "execution",
      );
      if (c.commit !== launchHead)
        fail(
          "Worker HEAD changed during execution. Keep HEAD and the approved implementation unchanged until the final experiment result.",
        );
    } catch (validationFailure) {
      workspaceValid = false;
      error = executionError(
        error,
        [
          executionErrorText(validationFailure),
          "No files were committed automatically. All changes remain in place. This run is permanently excluded from aggregation.",
          await runRecoveryAdvice(
            worker,
            evaluation,
            proof?.never_started ? undefined : launchHead,
            validationFailure,
          ),
        ].join("\n"),
      );
    }
    if (exitCode === 0 && !error) {
      try {
        let raw: string;
        try {
          raw = await readFile(
            await safePath(
              worker.worktree_path,
              join(evaluation.output_directory, "metrics.json"),
            ),
            "utf8",
          );
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          // The Worker names the run directory in its own command; a mismatch
          // with the allocated run number is the usual cause of a missing file.
          fail(
            "metrics.json not found in " +
              join(
                experimentRelativePath(worker),
                "run-" + evaluation.run_number,
              ) +
              ". On retry, set the output-directory argument to the next allocated run directory.",
          );
        }
        metrics = readMetrics(raw, { task: researchTask(owner) });
      } catch (e) {
        error = executionErrorText(e);
      }
    }
    let outputCommit: string | null = null;
    if (workspaceValid && !proof?.never_started) {
      try {
        const archive = await archiveRunOutputs(
          worker,
          evaluation,
          launchHead!,
        );
        outputCommit = archive?.commit ?? null;
        if (!archive)
          error = executionError(
            error,
            "Run produced no output directory to save",
          );
        else if (metrics && !archive.hasExecutionLog) {
          const directory =
            experimentRelativePath(worker) + "/run-" + evaluation.run_number;
          metrics = null;
          error = `Missing ${directory}/execution.log. Do not clear the output directory or delete the pre-created log. Retry with a new run directory.`;
        }
      } catch (archiveFailure) {
        archiveError = executionErrorText(archiveFailure);
      }
    }
    const finished = this.store.mutate(
      this.researchId,
      "evaluation_finished",
      (m) => {
        requireOwner(m.research);
        const e = this.store.evaluation(this.researchId, evalId);
        if (!unsettledStatuses.includes(e.status))
          fail("Execution is already final");
        if (
          e.pid !== evaluation.pid ||
          e.process_start_identity !== evaluation.process_start_identity
        )
          fail("Execution ownership changed while verifying exit");
        Object.assign(e, {
          exit_code: exitCode,
          finished_at: finishedAt,
          metrics,
          output_commit: outputCommit,
          archive_error: archiveError,
          error,
          status:
            exitCode === 0 && metrics && !error && !archiveError
              ? "succeeded"
              : "failed",
        });
        this.store.saveEvaluation(m, e);
        const w = this.store.worker(this.researchId, e.worker_id);
        if (
          !archiveError &&
          !TERMINAL_WORKERS.has(w.status) &&
          w.status !== "cancelling" &&
          w.status !== "api_error"
        )
          w.status = "running";
        this.store.saveWorker(m, w);
        return e;
      },
      requestId,
      fingerprint,
    );
    this.evaluationHeads.delete(evalId);
    if (archiveError)
      throw new AgentStorageError("Saving run outputs", archiveError);
    return finished;
  }
  /**
   * Generate the Worker's result from committed measurements and record the
   * supplied report. Both framework-owned files are saved in one Git commit.
   */
  async complete(
    workerId: string,
    reportText: string,
    session: SessionRef,
    requestId: string,
    status: "completed" | "abandoned",
  ) {
    if (status !== "completed" && status !== "abandoned")
      fail("status must be completed or abandoned");
    const fingerprint = hash(JSON.stringify({ workerId, status, reportText }));
    const previous = this.store.replay<CompletionRecord>(
      this.researchId,
      "result_recorded",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const w = this.store.worker(this.researchId, workerId);
    if (w.final_commit !== null)
      fail(
        "This Worker has already submitted its report. Do not call complete_worker again.",
      );
    if (w.status !== "running")
      fail(
        `complete_worker requires a running Worker. Current status: ${w.status}.`,
      );
    if (typeof reportText !== "string" || !reportText.trim())
      fail(
        "complete_worker requires nonempty report Markdown: findings and supporting file paths; for completed, measured results and selected/excluded runs; for abandoned, the reason to stop and what remains untested.",
      );
    if (reportText.length > 200000)
      fail(
        "Report exceeds 200000 characters. Keep detailed evidence as committed files and reference their paths.",
      );
    // Validate the committed implementation and run files before writing
    // framework-owned records. Agents do not construct an aggregate result.
    const validated = await this.validateWorker(workerId, "completion");
    const evaluations = this.store.evaluations(this.researchId, workerId);
    if (evaluations.some((run) => unsettledStatuses.includes(run.status)))
      fail(
        "Finish or stop all experiments and wait for their final status before completing this Worker.",
      );
    let result: ExperimentResult | null = null;
    if (status === "completed") {
      const { retained, selected } = await selectResultRuns(
        w,
        validated.commit,
        evaluations,
        this.store.reviews(this.researchId, workerId),
      );
      const task = researchTask(this.research());
      await validateArchivedRunMetrics(task, w, selected);
      await validateRetainedRunLogs(w, validated.commit, retained);
      result = aggregateResult(
        task,
        selected.map((run) => ({
          number: run.run_number,
          metrics: run.metrics!,
        })),
      );
    }
    if (status === "abandoned")
      await validateRetainedRunLogs(
        w,
        validated.commit,
        await retainedRuns(w, validated.commit, evaluations),
      );
    await validateLfsIntegrity(w.worktree_path, validated.commit);
    const evaluationsFingerprint = hash(JSON.stringify(evaluations));
    // Materialize the result and report only after run-file validation. Commit
    // exactly these records. A failure after writing begins terminates the Worker.
    try {
      const saved = await saveWorkerRecords(
        w,
        validated.commit,
        reportText,
        result,
      );
      const final = await this.validateWorker(workerId, "completion");
      await validateLfsIntegrity(w.worktree_path, final.commit);
      if (saved.commit !== final.commit)
        fail("Worker HEAD changed while recording the result and report.");
      return this.store.mutate<CompletionRecord>(
        this.researchId,
        "result_recorded",
        (m) => {
          const worker = this.store.worker(this.researchId, workerId);
          if (worker.status !== "running" || worker.final_commit !== null)
            fail("Worker is no longer active or already submitted a result");
          if (
            hash(
              JSON.stringify(this.store.evaluations(this.researchId, workerId)),
            ) !== evaluationsFingerprint
          )
            fail("Execution changed while validating result.json");
          Object.assign(worker, {
            final_commit: saved.commit,
            report: saved.report,
            result,
            session,
          });
          this.store.saveWorker(m, worker);
          return {
            worker_id: workerId,
            branch: worker.branch,
            worktree_path: worker.worktree_path,
            experiment_path: worker.experiment_path,
            final_commit: saved.commit,
            report_path: saved.reportPath,
            status,
            result_path: saved.resultPath,
            result,
          };
        },
        requestId,
        fingerprint,
      );
    } catch (error) {
      throw new AgentStorageError("Saving Worker result and report", error);
    }
  }

  closeWorker(workerId: string, session: SessionRef, requestId: string) {
    return this.store.mutate(
      this.researchId,
      "worker_completed",
      (m) => {
        const w = this.store.worker(this.researchId, workerId);
        if (!w.final_commit || !w.report || w.status !== "running")
          fail("Worker has not recorded a result");
        Object.assign(w, {
          session,
          status: w.result ? "completed" : "abandoned",
          finished_at: Date.now(),
        });
        this.store.saveWorker(m, w);
        this.notify(
          m,
          deliveryNotice(w),
          w.result ? "result" : "worker_abandoned",
          workerId,
        );
        return {};
      },
      requestId,
      hash(workerId),
    );
  }
  /**
   * The Researcher passes its handoff Markdown; the runtime saves it as
   * researcher_handoff.md in the Research directory, replacing the previous handoff, and
   * references its path in the successor summary. Nothing is committed: the
   * Researcher owns no worktree and the Research directory is not implementation code.
   */
  async refresh(handoffText: string, requestId: string, actor: Actor) {
    this.verify(actor, ["researcher"]);
    const fingerprint = hash(JSON.stringify({ handoffText }));
    const previous = this.store.replay<{ handoff_path: string }>(
      this.researchId,
      "researcher_refresh_requested",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const text = handoffText.replace(/\r\n/g, "\n").replace(/\n?$/, "\n");
    const research = this.research();
    this.requireAdmission(research);
    this.requireResearcherWork(actor, research);
    const relativePath = "researcher_handoff.md";
    try {
      await atomicWrite(
        await safePath(research.directory, relativePath, false),
        text,
      );
    } catch (error) {
      throw new AgentStorageError("Saving Researcher handoff", error);
    }
    return this.store.mutate(
      this.researchId,
      "researcher_refresh_requested",
      (m) => {
        this.requireAdmission(m.research);
        this.requireResearcherWork(actor, m.research);
        return { handoff_path: relativePath };
      },
      requestId,
      fingerprint,
    );
  }
  completeRefresh(refreshRequestId: string) {
    if (
      !this.store.hasReceipt(
        this.researchId,
        "researcher_refresh_requested",
        refreshRequestId,
      )
    )
      fail("No accepted refresh matches this completion");
    return this.store.mutate(
      this.researchId,
      "researcher_refreshed",
      (m) => {
        this.requireNotStopped(m.research);
        m.research.researcher_refresh_count++;
        return {};
      },
      refreshRequestId + ":complete",
    );
  }
  frontier(asOf?: number) {
    const snap = new PopulationReader(this.store, this.researchId).snapshot(
      asOf,
    );
    return paretoFront(resultPoints(snap), snap.task.primary);
  }
}

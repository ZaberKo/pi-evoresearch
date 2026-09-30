import { like } from "drizzle-orm";
import { settings } from "../store/schema.js";
import type { GuardCleanup } from "../resources/guard-report.js";
import { validateLfsIntegrity } from "../evaluation/tooling.js";
import { isDeepStrictEqual } from "node:util";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";
import { experimentRelativePath, runEvidencePaths } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { readMetrics } from "../evaluation/metrics.js";
import {
  validateResult,
  validateCommittedRunLogs,
} from "../evaluation/result.js";
import { parseReviewResult } from "../roles/review.js";
import { readFile, stat, writeFile } from "node:fs/promises";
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
  TaskLimits,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store, type Mutation } from "../store/index.js";
import { id, hash, fail, errorMessage, atomicWrite } from "../util.js";
import {
  safePath,
  git,
  head,
  validateCandidate,
  committedRecord,
} from "../git.js";
import {
  executionProcessState,
  inspectProcessGroup,
} from "../resources/process-group.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { isResearchStopped } from "../domain/research.js";
/** Returned by complete_worker once the result is recorded. */
export interface CompletionRecord {
  worker_id: string;
  branch: string;
  worktree_path: string;
  experiment_path: string;
  final_commit: string;
  report_path: string;
  status: "completed" | "abandoned";
  result_path: string | null;
  result: ExperimentResult | null;
}
export interface Actor {
  role: "researcher" | "worker" | "reviewer";
  worker_id?: string;

  token: string;
  nonce?: string;
}
function evaluationCapacityLimit(limits: TaskLimits): number | null {
  return limits.max_parallel_evaluations ?? limits.max_concurrent_workers;
}
export class ResearchService {
  constructor(
    readonly store: Store,
    readonly researchId: string,
    readonly inspectProcess = inspectProcessGroup,
  ) {}
  /** Terminal status does not release a slot while its commands/reviews drain. */
  reservedWorkerIds(): Set<string> {
    const ids = new Set(
      this.store
        .workers(this.researchId)
        .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
        .map((worker) => worker.worker_id),
    );
    for (const row of this.store.orm
      .select()
      .from(settings)
      .where(like(settings.key, "runtime:" + this.researchId + ":%"))
      .all()) {
      const runtime = row.data as {
        worker_id?: string;
        cleanup?: GuardCleanup;
      };
      if (
        runtime.worker_id &&
        runtime.cleanup &&
        runtime.cleanup.status !== "confirmed"
      )
        ids.add(runtime.worker_id);
    }
    return ids;
  }
  async reconcileExecutions(workerId?: string) {
    const inspected = await Promise.all(
      this.store
        .evaluations(this.researchId, workerId, [
          "starting",
          "running",
          "unknown",
        ])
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
          const current = this.store.evaluation(
            this.researchId,
            evaluation.evaluation_id,
          );
          if (
            current.pid !== evaluation.pid ||
            current.process_start !== evaluation.process_start
          )
            return {};
          if (["starting", "running", "unknown"].includes(current.status)) {
            current.status = "unknown";
            current.error =
              "Execution process has exited; verify durable outcome evidence before accepting a result";
            this.store.saveEvaluation(m, current);
          }
          return {};
        });
    return inspected.map(({ evaluation, state }) => ({
      evaluation_id: evaluation.evaluation_id,
      state,
    }));
  }
  async captureLogs(recover = false): Promise<void> {
    const evaluations = this.store.evaluations(
      this.researchId,
      undefined,
      recover ? undefined : ["starting", "running", "unknown"],
    );
    for (const evaluation of evaluations) {
      const target = "log:" + evaluation.evaluation_id;
      const old = this.store.watermarkedSession(
        this.researchId,
        target,
        this.research().state_version,
      );
      // Finished logs are sealed by finishEvaluation. Recovery only fills a
      // missing boundary, never reinterprets an already sealed historical log.
      if (recover && ["succeeded", "failed"].includes(evaluation.status) && old)
        continue;
      let bytes: number | undefined;
      try {
        bytes = await logSize(evaluation.log_path);
      } catch (error) {
        // Live scans retry inaccessible files; shutdown/recovery must report
        // failures so that an incomplete archive is not marked closed.
        if (recover) throw error;
        continue;
      }
      if (bytes === undefined || old?.bytes === bytes) continue;
      this.store.mutate(this.researchId, "execution_log_updated", (m) => {
        const current = this.store.evaluation(
          this.researchId,
          evaluation.evaluation_id,
        );
        // Finishing can overtake stat(); don't overwrite its final boundary.
        if (
          current.status !== evaluation.status ||
          current.log_path !== evaluation.log_path
        )
          return;
        this.store.watermark(
          this.researchId,
          target,
          m.research.state_version + 1,
          evaluation.log_path,
          bytes,
        );
      });
    }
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
      worker.status = status;
      worker.last_error = {
        source,
        operation,
        occurred_at: new Date().toISOString(),
        message:
          error + (lastResponse ? "\n\nLast response:\n" + lastResponse : ""),
      };
      this.store.saveWorker(m, worker);
      this.notify(
        m,
        `Worker ${workerId}\nStatus: ${status}\nStage: ${operation}\nReason: ${error.length > 1600 ? error.slice(0, 1600) + "…" : error}\nUse get_worker if you need the full error or evidence paths.${lastResponse ? "\n\nLast response:\n" + lastResponse : ""}`,
        "worker_problem",
        workerId,
      );
      this.settle(m);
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
        `Worker ${workerId} cancelled by the Researcher.\nReason: ${worker.cancellation!.reason}\nSaved worktree: ${worker.worktree_path}`,
        "worker_cancelled",
        workerId,
      );
      this.settle(m);
      return {};
    });
  }
  private settle(m: Mutation) {
    if (
      m.research.status === "pausing" &&
      !this.store
        .workers(this.researchId)
        .some((w) => !TERMINAL_WORKERS.has(w.status))
    )
      m.research.status = "paused";
  }
  verify(actor: Actor, roles: Actor["role"][]): void {
    const cap = this.store.capability(actor.token);
    if (
      !cap ||
      cap.research_id !== this.researchId ||
      cap.role !== actor.role ||
      !roles.includes(actor.role) ||
      cap.target !== (actor.worker_id ?? null)
    )
      fail("Unauthorized role", "forbidden");
    if (actor.role === "researcher") {
      const runtime = this.store.setting<{
        token: string;
        nonce: string;
        done?: boolean;
      }>("runtime:" + this.researchId + ":researcher");
      if (
        runtime &&
        (runtime.token !== actor.token || runtime.nonce !== actor.nonce)
      )
        fail("Researcher runtime is stale", "forbidden");
    }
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
    if (previous) return previous;
    this.checkDeadline();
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
      const parent = this.store.worker(this.researchId, parentId);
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
      // Read the branch once on acceptance. Additional empty commits are harmless;
      // changed code or evidence would no longer match the completed result/session.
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
    }
    const workerId = id();
    return this.store.mutate(
      this.researchId,
      "proposal_accepted",
      (m) => {
        this.requireNotStopped(m.research);
        this.verify(actor, ["researcher"]);
        if (m.research.status !== "running")
          fail(
            "Research is paused. Wait for the user to resume before launching new Workers; do not repeatedly retry launch_worker.",
            "paused",
          );
        if (m.research.researcher_status === "refresh_pending")
          fail("Researcher refresh is pending", "refresh_pending");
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
              "). No proposal was accepted. Wait for Workers and their process cleanup to finish, then retry.",
            "capacity_full",
          );
        const worktreePath = join(m.research.directory, "worktrees", workerId);
        const experimentPath = join(worktreePath, "evo-" + workerId);
        const worker: Worker = {
          worker_id: workerId,
          research_id: this.researchId,
          parent_worker_id: parentId,
          parent_commit: parentCommit,
          status: "queued",
          description,
          assignment: {
            file_path: join(experimentPath, "assignment.md"),
            content: assignment,
          },
          worktree_path: worktreePath,
          branch: "evo-" + workerId,
          experiment_path: experimentPath,
          created_at: now,
          finished_at: null,

          final_commit: null,
          candidate_commit: null,
          report: null,
          result: null,
          session: null,
          researcher_session_snapshot: researcherSessionSnapshot,
          last_error: null,
          runner_token: this.store.issueToken(
            this.researchId,
            "worker",
            workerId,
          ),
        };
        this.store.saveWorker(m, worker);
        m.research.worker_launches++;
        if (
          l.max_proposals !== null &&
          m.research.worker_launches >= l.max_proposals
        ) {
          m.research.status = "pausing";
          m.research.pause_reason = "budget";
          this.notify(
            m,
            "Proposal budget reached. Do not submit new proposals. Accepted Workers continue; collect their results.",
            "budget",
          );
        }
        return { worker_id: workerId, status: "accepted" };
      },
      requestId,
      fingerprint,
    );
  }
  pause(reason: "user" | "budget" = "user", requestId?: string) {
    return this.store.mutate(
      this.researchId,
      "paused",
      (m) => {
        this.requireNotStopped(m.research);
        m.research.status = "pausing";
        m.research.pause_reason = reason;
        this.notify(
          m,
          `Research paused (${reason}). Do not submit new proposals. Already accepted Workers continue; collect and summarize their results.`,
          "pause",
        );
        this.settle(m);
        return { status: m.research.status };
      },
      requestId,
      hash(reason),
    );
  }
  resume(requestId?: string, task?: import("../protocol/index.js").TaskSpec) {
    return this.store.mutate(
      this.researchId,
      "resumed",
      (m) => {
        this.requireNotStopped(m.research);
        if (!task && m.research.researcher_status === "refresh_pending")
          fail(
            "Researcher is already rebuilding. Wait for it to become ready before resuming proposal dispatch.",
          );
        const retryResearcher = m.research.researcher_status === "failed";
        const retryOnly = retryResearcher && task === undefined;
        if (m.research.status === "running" && !retryResearcher)
          fail("Research is already running");
        if (
          task &&
          (task.repo !== researchTask(m.research).repo ||
            task.comparison_hash !== researchTask(m.research).comparison_hash)
        )
          fail(
            "resume task must preserve base_branch, repository, the research spec and the task text apart from limits. Change only limits; use start for a different research.",
          );
        const l = task?.limits ?? m.research.limits;
        if (
          !retryOnly &&
          ((l.max_proposals !== null &&
            m.research.worker_launches >= l.max_proposals) ||
            (l.max_walltime !== null &&
              Date.now() - m.research.created_at >= l.max_walltime * 1000))
        )
          fail(
            "Research budget is exhausted. Increase or remove the exhausted max_proposals/max_walltime in research.md, then use /evoresearch resume; used totals are not reset.",
            "budget_exhausted",
          );
        let limitsMessage = "";
        if (task) {
          const before = m.research.limits;
          m.research.limits = task.limits;
          this.store.setSetting(
            "budget_source:" +
              this.researchId +
              ":" +
              (m.research.state_version + 1),
            {
              path: task.path,
              raw: task.raw,
              hash: task.hash,
              before,
              limits: task.limits,
            },
          );
          limitsMessage = `Task limits updated. Before: ${JSON.stringify(before)}; now: ${JSON.stringify(task.limits)}. Used totals and baseline are unchanged.`;
        }
        let retryMessage = "";
        if (retryResearcher) {
          const context = this.store.setting<ResearcherContext>(
            researcherContextKey(this.researchId),
          );
          const previous = {
            old_session:
              m.research.researcher_session ?? context?.source ?? null,
            reason: m.research.last_error?.message ?? "Researcher failed",
          };
          this.store.setSetting(researcherContextKey(this.researchId), {
            request_id: requestId ?? id(),
            kind: "retry",
            source: previous.old_session,
            notice: context?.notice,
          } satisfies ResearcherContext);
          m.research.researcher_status = "refresh_pending";
          m.research.last_error = null;
          retryMessage = [
            `Your previous conversation ended with an error: ${previous.reason}`,
            "Continue from the supplied summary and current Worker states. Check the outcome of earlier actions before repeating them; accepted Workers have not been relaunched.",
          ].join("\n");
        }
        if (!retryOnly) {
          m.research.status = "running";
          m.research.pause_reason = null;
        }
        this.notify(
          m,
          [
            retryOnly
              ? `Your conversation is restarting. Research remains ${m.research.status}; accepted Workers and used budgets are unchanged.`
              : "Research resumed. Continue proposing work when capacity is available.",
            limitsMessage,
            retryMessage,
          ]
            .filter(Boolean)
            .join("\n\n"),
          "resume",
        );
        return { status: m.research.status };
      },
      requestId,
      task ? hash(task.raw) : undefined,
    );
  }
  checkDeadline() {
    const s = this.research();
    if (
      !isResearchStopped(s) &&
      s.status === "running" &&
      ((s.limits.max_walltime !== null &&
        Date.now() - s.created_at >= s.limits.max_walltime * 1000) ||
        (s.limits.max_proposals !== null &&
          s.worker_launches >= s.limits.max_proposals))
    )
      this.pause("budget");
  }
  message(text: string, mode: "queue" | "steer", requestId: string) {
    if (!text.trim()) fail("Message is empty");
    return this.store.mutate(
      this.researchId,
      "user_message",
      (m) => {
        this.requireNotStopped(m.research);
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
          const message = this.store
            .messages(this.researchId)
            .find((x) => x.message_id === messageId);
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
  updateWorker(
    workerId: string,
    patch: Partial<Worker>,
    type = "worker_changed",
  ) {
    return this.store.mutate(this.researchId, type, (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (
        (patch.worker_id !== undefined &&
          patch.worker_id !== worker.worker_id) ||
        (patch.research_id !== undefined &&
          patch.research_id !== worker.research_id)
      )
        fail("Worker identity is immutable");
      if (
        TERMINAL_WORKERS.has(worker.status) &&
        patch.status !== undefined &&
        patch.status !== worker.status
      )
        fail("Terminal Worker cannot be reopened");
      const updated = { ...worker, ...patch };
      this.store.saveWorker(m, updated);
      this.settle(m);
      return updated;
    });
  }
  async candidate(
    workerId: string,
    phase: "review" | "execution" | "completion" = "review",
  ) {
    const w = this.store.worker(this.researchId, workerId);
    const runs = this.store.evaluations(this.researchId, workerId);
    const commit = await head(w.worktree_path);
    // Completion validates the measured Git history and results, not review approval.
    const reviews =
      phase === "completion"
        ? []
        : this.store.reviews(this.researchId, workerId);
    if (
      reviews.some(
        (r) => !Number.isSafeInteger(r.run_boundary) || r.run_boundary < 0,
      )
    )
      fail("Invalid review run boundary in research records");
    const review = reviews.findLast((r) => r.candidate_commit === commit);
    const writable =
      phase === "execution" &&
      review?.status === "completed" &&
      review.decision === "approved"
        ? runEvidencePaths(
            w,
            runs.filter(
              (run) =>
                run.run_number > review.run_boundary &&
                run.candidate_commit === commit,
            ),
          )
        : [];
    const candidate = await validateCandidate(w, writable);
    if (candidate.commit !== commit)
      fail(
        "Worker HEAD changed during validation; finish concurrent Git operations before retrying.",
      );
    // Once prior runs were committed for a review, later revisions cannot rewrite them.
    const boundary = reviews.findLast((r) => r.run_boundary > 0);
    if (boundary) {
      const paths = runEvidencePaths(
        w,
        runs.filter((run) => run.run_number <= boundary.run_boundary),
      );
      if (paths.length) {
        const changed = (
          await git(w.worktree_path, [
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            boundary.candidate_commit,
            commit,
            "--",
            ...paths.map((path) => ":(literal)" + path),
          ])
        )
          .split("\0")
          .filter(Boolean);
        if (changed.length)
          fail(
            "Previously saved run evidence changed. Restore these files; review cannot authorize rewriting past measurements:\n" +
              changed.map((path) => "- " + JSON.stringify(path)).join("\n"),
          );
      }
    }
    // Check all recorded measurements, not only the runs selected in result.json.
    for (const run of runs) {
      if (!run.metrics) continue;
      const actual = readMetrics(
        await readFile(
          await safePath(
            w.worktree_path,
            join(run.output_directory, "metrics.json"),
          ),
          "utf8",
        ),
        { task: researchTask(this.research()) },
      );
      if (!isDeepStrictEqual(actual, run.metrics))
        fail(
          "Metrics changed after execution: " +
            join(run.output_directory, "metrics.json") +
            ". Restore the original measured file; do not rewrite past measurements.",
        );
    }
    const assignment = (
      await committedRecord(researchTask(this.research()), w, "assignment.md")
    ).text;
    if (
      assignment.replaceAll("\r\n", "\n") !==
      w.assignment.content.replaceAll("\r\n", "\n")
    )
      fail("Assignment differs from accepted assignment");
    return candidate;
  }
  startReview(
    workerId: string,
    candidate: { commit: string },
    reviewId: string,
    reviewerId: string,
  ) {
    return this.store.mutate(this.researchId, "review_started", (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (
        TERMINAL_WORKERS.has(worker.status) ||
        worker.status === "cancelling" ||
        worker.final_commit !== null ||
        worker.status === "evaluating" ||
        this.store
          .evaluations(this.researchId, workerId)
          .some((e) => ["starting", "running", "unknown"].includes(e.status)) ||
        this.store
          .reviews(this.researchId, workerId)
          .some((r) => r.status === "running")
      )
        fail(
          "request_review cannot start while Worker status is " +
            worker.status +
            " or another review/experiment remains active",
        );
      this.store.saveReview(m, {
        run_boundary: this.store
          .evaluations(this.researchId, workerId)
          .reduce((max, run) => Math.max(max, run.run_number), 0),
        review_id: reviewId,
        reviewer_id: reviewerId,
        decision: null,
        research_id: this.researchId,
        worker_id: workerId,
        candidate_commit: candidate.commit,
        status: "running",
        feedback: "",
        session: null,
        created_at: Date.now(),
        finished_at: null,
        last_error: null,
      });
      this.store.saveWorker(m, {
        ...worker,
        status: "reviewing",
        candidate_commit: candidate.commit,
      });
      return {};
    });
  }
  finishReviewError(reviewId: string, message: string, operation: string) {
    this.store.mutate(this.researchId, "review_failed", (m) => {
      const review = this.store
        .reviews(this.researchId)
        .find((r) => r.review_id === reviewId);
      if (!review || review.status !== "running") return;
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
      "candidate_commit" | "decision" | "feedback" | "session"
    >,
    requestId: string,
    reviewId: string,
  ) {
    result = { ...result, ...parseReviewResult(result) };
    const fingerprint = hash(
      JSON.stringify({
        workerId,
        reviewId,
        candidate_commit: result.candidate_commit,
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
    const current = await this.candidate(workerId);
    if (current.commit !== result.candidate_commit)
      fail(
        "Candidate changed during review: the worktree no longer matches the frozen implementation (files were added, modified or removed while the Reviewer worked). Run `git status`, remove stray files or commit intended changes, then call request_review() again.",
      );
    return this.store.mutate(
      this.researchId,
      "implementation_reviewed",
      (m) => {
        const w = this.store.worker(this.researchId, workerId);
        if (w.status !== "reviewing" || w.final_commit !== null)
          fail("Worker is not awaiting implementation review");
        const pending = this.store
          .reviews(this.researchId, workerId)
          .find((r) => r.review_id === reviewId);
        if (
          !pending ||
          pending.status !== "running" ||
          pending.candidate_commit !== result.candidate_commit
        )
          fail("Review is not running for this candidate");
        const review: Review = {
          ...pending,
          ...result,
          status: "completed",
          finished_at: Date.now(),
          last_error: null,
        };
        this.store.saveReview(m, review);
        w.status = "running";
        w.candidate_commit = result.candidate_commit;
        this.store.saveWorker(m, w);
        this.settle(m);
        return review;
      },
      requestId,
      fingerprint,
    );
  }
  hasEvaluationCapacity(): boolean {
    const limit = evaluationCapacityLimit(this.research().limits);
    return (
      limit === null ||
      this.store
        .evaluations(this.researchId)
        .filter((e) => ["starting", "running", "unknown"].includes(e.status))
        .length < limit
    );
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
    const candidate = await this.candidate(workerId, "execution");
    const priorReview = this.store.reviews(this.researchId, workerId).at(-1);
    let reviewChanges = "";
    if (priorReview && priorReview.candidate_commit !== candidate.commit) {
      const paths = (
        await git(this.store.worker(this.researchId, workerId).worktree_path, [
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          priorReview.candidate_commit,
          candidate.commit,
          "--",
        ])
      )
        .split("\0")
        .filter(Boolean);
      reviewChanges =
        "\nHEAD differs from the last reviewed commit. " +
        (paths.length
          ? "Changed files:\n" +
            paths.map((path) => "- " + JSON.stringify(path)).join("\n")
          : "No file differences, but the new commit still requires approval.");
    }
    return this.store.mutate(
      this.researchId,
      "evaluation_started",
      (m) => {
        beforeAccept?.();
        if (
          this.store.setting(
            "evaluation_cancelled:" + this.researchId + ":" + requestId,
          )
        )
          fail("Execution request cancelled before shell start");
        const w = this.store.worker(this.researchId, workerId);
        if (
          TERMINAL_WORKERS.has(w.status) ||
          w.status === "cancelling" ||
          w.final_commit !== null
        )
          fail("Worker no longer active");
        if (w.status === "reviewing")
          fail("Wait for the current implementation review to finish");
        const latestReview = this.store
          .reviews(this.researchId, workerId)
          .findLast((r) => r.candidate_commit === candidate.commit);
        if (
          !latestReview ||
          latestReview.status !== "completed" ||
          latestReview.decision !== "approved"
        )
          fail(
            "Formal experiments require Reviewer approval for the current commit. Commit the implementation and assignment, call request_review(), and obtain approval before background_bash({command, evaluation: true}). A completed review requesting changes is not approval." +
              reviewChanges,
          );
        const all = this.store.evaluations(this.researchId);
        if (
          all.some(
            (e) =>
              e.worker_id === workerId &&
              ["starting", "running", "unknown"].includes(e.status),
          )
        )
          fail("Worker already has an execution");
        const evaluationLimit = evaluationCapacityLimit(m.research.limits);
        if (
          evaluationLimit !== null &&
          all.filter((e) =>
            ["starting", "running", "unknown"].includes(e.status),
          ).length >= evaluationLimit
        )
          fail("Execution capacity full", "capacity_full");
        const runNumber =
          all
            .filter((e) => e.worker_id === workerId)
            .reduce((max, e) => Math.max(max, e.run_number), 0) + 1;
        const output = join(w.experiment_path, "run-" + String(runNumber));
        const evaluation: Evaluation = {
          evaluation_id: id(),
          research_id: this.researchId,
          worker_id: workerId,
          run_number: runNumber,
          output_directory: output,
          candidate_commit: candidate.commit,
          command,
          status: "starting",
          created_at: Date.now(),
          ended_at: null,
          pid: null,
          process_start: null,
          exit_code: null,
          metrics: null,
          log_path: join(output, "execution.log"),
          error: null,
        };
        this.store.saveEvaluation(m, evaluation);
        w.status = "evaluating";
        w.candidate_commit = candidate.commit;
        this.store.saveWorker(m, w);
        return evaluation;
      },
      requestId,
      fingerprint,
    );
  }
  evaluationProcess(evalId: string, pid: number, start: string) {
    return this.store.mutate(this.researchId, "evaluation_process", (m) => {
      const e = this.store.evaluation(this.researchId, evalId);
      if (e.status === "running" && e.pid === pid && e.process_start === start)
        return e;
      if (e.status !== "starting") fail("Execution was already started");
      if (!Number.isSafeInteger(pid) || pid <= 0 || !start)
        fail("Invalid execution process identity");
      Object.assign(e, { pid, process_start: start, status: "running" });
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
    const evaluation = this.store.evaluation(this.researchId, evalId);
    if (!["starting", "running", "unknown"].includes(evaluation.status))
      fail("Execution is already final");
    const worker = this.store.worker(this.researchId, evaluation.worker_id);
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
          const e = this.store.evaluation(this.researchId, evalId);
          if (!["starting", "running", "unknown"].includes(e.status))
            fail("Execution is already final");
          e.status = "unknown";
          e.error =
            "Cannot confirm execution process exit; execution remains unresolved";
          this.store.saveEvaluation(m, e);
          return e;
        },
        requestId,
        fingerprint,
      );
    if (exitCode === 0 && !error) {
      try {
        const c = await this.candidate(worker.worker_id, "execution");
        if (c.commit !== evaluation.candidate_commit)
          fail(
            "Worker HEAD changed during execution. Keep the approved commit unchanged until the experiment has finished validation; commit artifacts only after the final tool result.",
          );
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
              "; this execution owns that run directory, so pass it to the evaluator's output-directory argument",
          );
        }
        metrics = readMetrics(raw, { task: researchTask(this.research()) });
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }
    // The shell caller drains, syncs and closes its log before this request.
    // Commit the final read boundary with the outcome, including short runs
    // which finish between periodic scans.
    let finalLogBytes: number | undefined;
    try {
      finalLogBytes = await logSize(evaluation.log_path);
    } catch (logError) {
      // Confirmed process exit still records failure. A log failure must not
      // strand a running record, or silently turn incomplete evidence into success.
      error = [
        error,
        "Cannot record final log boundary: " + errorMessage(logError),
      ]
        .filter(Boolean)
        .join("; ");
    }
    return this.store.mutate(
      this.researchId,
      "evaluation_finished",
      (m) => {
        const e = this.store.evaluation(this.researchId, evalId);
        if (!["starting", "running", "unknown"].includes(e.status))
          fail("Execution is already final");
        if (
          e.pid !== evaluation.pid ||
          e.process_start !== evaluation.process_start
        )
          fail("Execution ownership changed while verifying exit");
        Object.assign(e, {
          exit_code: exitCode,
          ended_at: Date.now(),
          metrics,
          error,
          status: exitCode === 0 && metrics && !error ? "succeeded" : "failed",
        });
        this.store.saveEvaluation(m, e);
        if (finalLogBytes !== undefined)
          this.store.watermark(
            this.researchId,
            "log:" + evalId,
            m.research.state_version + 1,
            e.log_path,
            finalLogBytes,
          );
        const w = this.store.worker(this.researchId, e.worker_id);
        if (!TERMINAL_WORKERS.has(w.status) && w.status !== "cancelling")
          w.status = "running";
        this.store.saveWorker(m, w);
        return e;
      },
      requestId,
      fingerprint,
    );
  }
  /**
   * Record the Worker's result. The runtime writes and commits report.md from
   * the supplied Markdown; result.json and the selected run evidence must
   * already be committed by the Worker.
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
    if (w.status !== "running" || w.final_commit !== null)
      fail(
        "complete_worker requires an active Worker without a submitted result; current status: " +
          w.status +
          ", result recorded: " +
          (w.final_commit !== null) +
          ". Wait for running work/review, and do not resubmit a recorded result.",
      );
    if (typeof reportText !== "string" || !reportText.trim())
      fail(
        "complete_worker requires nonempty report Markdown: findings and evidence paths; for completed, measured results and selected/excluded runs; for abandoned, the reason to stop and what remains untested.",
      );
    if (reportText.length > 200000)
      fail(
        "Report exceeds 200000 characters. Keep detailed evidence as committed files and reference their paths.",
      );
    // Implementation, result.json and run evidence must already be committed
    // and valid before anything is written: a rejected result leaves the
    // branch untouched.
    const candidate = await this.candidate(workerId, "completion");
    const evaluations = this.store.evaluations(this.researchId, workerId);
    if (
      evaluations.some((run) =>
        ["starting", "running", "unknown"].includes(run.status),
      )
    )
      fail("Finish or resolve all executions before closing this Worker");
    let result: ExperimentResult | null = null;
    if (status === "completed") {
      const resultFile = await committedRecord(
        researchTask(this.research()),
        w,
        "result.json",
      );
      if (resultFile.commit !== candidate.commit)
        fail(
          "Worker HEAD changed while validating completion. Retry against a stable HEAD.",
        );
      result = await validateResult(
        resultFile.text,
        this.research(),
        w,
        candidate,
        evaluations,
      );
    }
    if (status === "abandoned")
      await validateCommittedRunLogs(w, candidate.commit, evaluations);
    await validateLfsIntegrity(w.worktree_path, candidate.commit);
    const evidenceFingerprint = hash(JSON.stringify(evaluations));
    // Only now write the report into the Worker's own record directory and
    // commit it on top of the validated commit.
    const reportPath = experimentRelativePath(w) + "/report.md";
    try {
      await writeFile(
        await safePath(w.worktree_path, reportPath, false),
        reportText.replace(/\r\n/g, "\n").replace(/\n?$/, "\n"),
      );
      await git(w.worktree_path, ["add", "--", reportPath]);
      if (
        (
          await git(w.worktree_path, [
            "status",
            "--porcelain",
            "--",
            reportPath,
          ])
        ).trim()
      )
        await git(w.worktree_path, [
          ...(await this.commitIdentity(w.worktree_path)),
          "commit",
          "--quiet",
          "--only",
          "-m",
          "Record report for Worker " + workerId,
          "--",
          reportPath,
        ]);
    } catch (error) {
      throw new Error(
        "Could not write or commit " +
          reportPath +
          " in " +
          w.worktree_path +
          ". The Worker is not complete. Check the path, filesystem permissions and Git error below, " +
          "resolve the cause, then retry complete_worker({status, report}). The report may already be written or staged; " +
          "preserve the measured implementation and run evidence. Details: " +
          errorMessage(error),
        { cause: error },
      );
    }
    const final = await this.candidate(workerId, "completion");
    const report = await committedRecord(
      researchTask(this.research()),
      w,
      "report.md",
    );
    const changed = (
      await git(w.worktree_path, [
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        candidate.commit,
        final.commit,
        "--",
      ])
    )
      .split("\0")
      .filter(Boolean);
    if (report.commit !== final.commit || changed.some((p) => p !== reportPath))
      fail(
        "Worker HEAD changed while recording the report. Finish concurrent edits/commits, then retry complete_worker() against a stable HEAD.",
      );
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
          ) !== evidenceFingerprint
        )
          fail("Execution changed while validating result.json");
        Object.assign(worker, {
          final_commit: report.commit,
          report: {
            file_path: join(worker.experiment_path, "report.md"),
            content: report.text,
          },
          result,
          session,
        });
        this.store.saveWorker(m, worker);
        return {
          worker_id: workerId,
          branch: worker.branch,
          worktree_path: worker.worktree_path,
          experiment_path: worker.experiment_path,
          final_commit: report.commit,
          report_path: reportPath,
          status,
          result_path: result
            ? experimentRelativePath(worker) + "/result.json"
            : null,
          result,
        };
      },
      requestId,
      fingerprint,
    );
  }
  /** Fall back to a fixed identity only where the worktree has none configured. */
  private async commitIdentity(worktree: string): Promise<string[]> {
    const configured = await Promise.all(
      ["user.name", "user.email"].map((key) =>
        git(worktree, ["config", "--get", key]).catch(() => ""),
      ),
    );
    return configured.every((value) => value.trim())
      ? []
      : [
          "-c",
          "user.name=pi-evoresearch",
          "-c",
          "user.email=pi-evoresearch@localhost",
        ];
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
          `Worker ${workerId} ${w.status}. Worktree: ${w.worktree_path}
Report: ${w.final_commit}:${experimentRelativePath(w)}/report.md (${w.report.file_path})
${w.result ? "Result: " + JSON.stringify(w.result) : "No comparable final result was submitted."}`,
          w.result ? "result" : "worker_abandoned",
          workerId,
        );
        this.settle(m);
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
   * Researcher owns no worktree and the Research directory is not candidate code.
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
    this.requireNotStopped(research);
    const relativePath = "researcher_handoff.md";
    await atomicWrite(
      await safePath(research.directory, relativePath, false),
      text,
    );
    return this.store.mutate(
      this.researchId,
      "researcher_refresh_requested",
      (m) => {
        this.requireNotStopped(m.research);
        this.verify(actor, ["researcher"]);
        m.research.researcher_status = "refresh_pending";
        this.store.setSetting(researcherContextKey(this.researchId), {
          request_id: requestId,
          kind: "refresh",
          source: null,
        } satisfies ResearcherContext);
        return { handoff_path: relativePath };
      },
      requestId,
      fingerprint,
    );
  }
  frontier(asOf?: number) {
    const snap = this.store.snapshot(this.researchId, asOf);
    return paretoFront(resultPoints(snap), researchTask(snap.research).primary);
  }
}

async function logSize(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    // A failure before shell startup may legitimately have no log file.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

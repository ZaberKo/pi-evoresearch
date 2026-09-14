import { readMetrics } from "../evaluation/metrics.js";
import { validateResult } from "../evaluation/result.js";
import { parseReviewResult } from "../roles/review.js";
import { isDeepStrictEqual } from "node:util";
import { readFile, stat } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import type {
  Research,
  Worker,
  InboxMessage,
  SessionRef,
  DispatchSource,
  Review,
  Evaluation,
  Metrics,
  Snapshot,
  ListFilters,
  ListSort,
  Page,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store, type Mutation } from "../store/index.js";
import { id, hash, fail, errorMessage } from "../util.js";
import {
  safePath,
  head,
  validateCandidate,
  committedRecord,
  readAt,
} from "../git.js";
import { verifyInputs, type InputFingerprints } from "../evaluation/inputs.js";
import {
  executionProcessState,
  inspectProcessGroup,
} from "../resources/process-group.js";
import { paretoFront } from "../domain/frontier.js";
export interface Actor {
  role: "researcher" | "worker" | "reviewer";
  worker_id?: string;
  epoch: number;
  token: string;
  nonce?: string;
}
export class ResearchService {
  constructor(
    readonly store: Store,
    readonly researchId: string,
    readonly inspectProcess = inspectProcessGroup,
  ) {}
  async reconcileExecutions() {
    const inspected = await Promise.all(
      this.store
        .evaluations(this.researchId, undefined, [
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
        this.research().state_seq,
      );
      // Finished logs are sealed by finishEvaluation. Recovery only fills a
      // missing boundary, never reinterprets an already sealed historical log.
      if (recover && ["succeeded", "failed"].includes(evaluation.status) && old)
        continue;
      try {
        const bytes = await logSize(evaluation.log_path);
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
            m.research.state_seq + 1,
            evaluation.log_path,
            bytes,
          );
        });
      } catch {
        // A live log may be temporarily unavailable; the next scan retries it.
      }
    }
  }
  research() {
    return this.store.getResearch(this.researchId);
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
    status: "failed" | "needs_decision" | "running",
  ) {
    return this.store.mutate(this.researchId, "worker_problem", (m) => {
      const worker = this.store.worker(this.researchId, workerId);
      if (TERMINAL_WORKERS.has(worker.status)) return {};
      worker.status = status;
      worker.error = error;
      this.store.saveWorker(m, worker);
      this.notify(
        m,
        "Worker " + workerId + ": " + error,
        "worker_problem",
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
    if (
      actor.role === "researcher" &&
      actor.epoch !== this.research().researcher_epoch
    )
      fail("Stale researcher epoch", "stale_epoch");
  }
  async launch(
    parentId: string | null,
    assignment: string,
    source: DispatchSource,
    requestId: string,
    actor: Actor,
  ) {
    this.verify(actor, ["researcher"]);
    const fingerprint = hash(JSON.stringify({ parentId, assignment }));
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
    let parentCommit = research.task.base_commit;
    if (parentId !== null) {
      const parent = this.store.worker(this.researchId, parentId);
      if (
        parent.status !== "completed" ||
        !parent.final_commit ||
        !parent.session
      )
        fail("Parent must be completed with a final session");
      parentCommit = parent.final_commit;
      try {
        if ((await head(parent.worktree)) !== parentCommit)
          fail("Parent worktree HEAD changed after completion");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (
      !Number.isSafeInteger(source.state_seq) ||
      source.state_seq < 1 ||
      source.state_seq > research.state_seq
    )
      fail("Invalid dispatch history sequence");
    const workerId = id();
    return this.store.mutate(
      this.researchId,
      "proposal_accepted",
      (m) => {
        this.verify(actor, ["researcher"]);
        if (m.research.status !== "running")
          fail("Research is paused", "paused");
        if (m.research.researcher_status === "refresh_pending")
          fail("Researcher refresh is pending", "refresh_pending");
        const l = m.research.limits;
        const now = Date.now();
        if (
          (l.max_proposals !== null &&
            m.research.accepted_proposals >= l.max_proposals) ||
          (l.max_walltime !== null &&
            now - m.research.created_at >= l.max_walltime * 1000)
        )
          fail("Research budget exhausted", "budget_exhausted");
        if (
          l.max_workers !== null &&
          this.store
            .workers(this.researchId)
            .filter((w) => !TERMINAL_WORKERS.has(w.status)).length >=
            l.max_workers
        )
          fail("Worker capacity full", "capacity_full");
        const worker: Worker = {
          worker_id: workerId,
          research_id: this.researchId,
          parent_worker_id: parentId,
          parent_commit: parentCommit,
          status: "queued",
          assignment,
          assignment_hash: hash(assignment),
          assignment_title:
            assignment
              .split("\n")
              .find((x) => x.trim())
              ?.replace(/^#+\s*/, "")
              .slice(0, 140) ?? workerId,
          worktree: join(m.research.directory, "worktrees", workerId),
          branch: "evo-" + workerId,
          record_directory: "evo-" + workerId,
          created_at: now,
          completed_at: null,

          completed_seq: null,
          final_commit: null,
          candidate_commit: null,
          code_hash: null,
          report_path: null,
          metrics: null,
          session: null,
          source: {
            ...source,
            assignment_hash: hash(assignment),
            config: m.research.config.effective,
          },
          repair_count: 0,
          error: null,
          runner_token: this.store.issueToken(
            this.researchId,
            "worker",
            workerId,
          ),
        };
        this.store.saveWorker(m, worker);
        m.research.accepted_proposals++;
        if (
          l.max_proposals !== null &&
          m.research.accepted_proposals >= l.max_proposals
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
        m.research.status = "pausing";
        m.research.pause_reason = reason;
        this.notify(
          m,
          "Research paused (" +
            reason +
            "). Do not submit new proposals. Already accepted Workers continue; collect and summarize their results.",
          "pause",
        );
        this.settle(m);
        return { status: m.research.status };
      },
      requestId,
      hash(reason),
    );
  }
  resume(requestId?: string) {
    return this.store.mutate(
      this.researchId,
      "resumed",
      (m) => {
        if (m.research.status === "running")
          fail("Research is already running");
        const l = m.research.limits;
        if (
          (l.max_proposals !== null &&
            m.research.accepted_proposals >= l.max_proposals) ||
          (l.max_walltime !== null &&
            Date.now() - m.research.created_at >= l.max_walltime * 1000)
        )
          fail(
            "Increase or remove the exhausted budget before resuming",
            "budget_exhausted",
          );
        m.research.status = "running";
        m.research.pause_reason = null;
        this.notify(
          m,
          "Research resumed. Continue proposing work when capacity is available.",
          "resume",
        );
        return { status: "running" };
      },
      requestId,
    );
  }
  checkDeadline() {
    const s = this.research();
    if (
      s.status === "running" &&
      ((s.limits.max_walltime !== null &&
        Date.now() - s.created_at >= s.limits.max_walltime * 1000) ||
        (s.limits.max_proposals !== null &&
          s.accepted_proposals >= s.limits.max_proposals))
    )
      this.pause("budget");
  }
  message(text: string, mode: "queue" | "steer", requestId: string) {
    if (!text.trim()) fail("Message is empty");
    return this.store.mutate(
      this.researchId,
      "user_message",
      (m) => ({
        message_id: this.notify(m, text, "user", null, mode).message_id,
      }),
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
  async candidate(workerId: string, forReview = false) {
    const w = this.store.worker(this.researchId, workerId);
    const candidate = await validateCandidate(
      this.research().task,
      w,
      forReview,
    );
    const path = w.record_directory + "/assignment.md";
    const assignment = forReview
      ? await readFile(await safePath(w.worktree, path), "utf8")
      : (await committedRecord(this.research().task, w, "assignment.md")).text;
    if (
      assignment.replaceAll("\r\n", "\n") !==
      w.assignment.replaceAll("\r\n", "\n")
    )
      fail("Assignment differs from accepted assignment");
    return candidate;
  }
  async acceptReview(
    workerId: string,
    result: Omit<
      Review,
      "review_id" | "research_id" | "worker_id" | "created_at"
    >,
    requestId: string,
  ) {
    result = { ...result, ...parseReviewResult(result) };
    const fingerprint = hash(
      JSON.stringify({
        workerId,
        candidate_commit: result.candidate_commit,
        code_hash: result.code_hash,
        verdict: result.verdict,
        feedback: result.feedback,
        evidence: result.evidence,
      }),
    );
    const previous = this.store.replay<Review>(
      this.researchId,
      "implementation_reviewed",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const current = await this.candidate(workerId, true);
    if (
      current.commit !== result.candidate_commit ||
      current.code_hash !== result.code_hash
    )
      fail("Candidate changed during review");
    return this.store.mutate(
      this.researchId,
      "implementation_reviewed",
      (m) => {
        const w = this.store.worker(this.researchId, workerId);
        if (w.status !== "reviewing" || w.final_commit !== null)
          fail("Worker is not awaiting implementation review");
        const review: Review = {
          ...result,
          review_id: id(),
          research_id: this.researchId,
          worker_id: workerId,
          created_at: Date.now(),
        };
        this.store.saveReview(m, review);
        w.code_hash = null;
        if (result.verdict === "pass")
          Object.assign(w, {
            status: "running",
            candidate_commit: result.candidate_commit,
            code_hash: result.code_hash,
          });
        else if (
          result.verdict === "needs_decision" ||
          (m.research.limits.max_repairs !== null &&
            w.repair_count >= m.research.limits.max_repairs)
        ) {
          Object.assign(w, {
            status: "needs_decision",
            error: result.feedback,
          });
          this.notify(
            m,
            "Worker " + workerId + " needs a new decision: " + result.feedback,
            "needs_decision",
            workerId,
          );
        } else {
          w.status = "running";
          w.repair_count++;
        }
        this.store.saveWorker(m, w);
        this.settle(m);
        return review;
      },
      requestId,
      fingerprint,
    );
  }
  async beginEvaluation(workerId: string, command: string, requestId: string) {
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
    const candidate = await this.candidate(workerId);
    return this.store.mutate(
      this.researchId,
      "evaluation_started",
      (m) => {
        if (
          this.store.setting(
            "evaluation_cancelled:" + this.researchId + ":" + requestId,
          )
        )
          fail("Execution request cancelled before shell start");
        const w = this.store.worker(this.researchId, workerId);
        if (TERMINAL_WORKERS.has(w.status) || w.final_commit !== null)
          fail("Worker no longer active");
        const review = this.store.reviews(this.researchId, workerId).at(-1);
        if (
          !review ||
          review.verdict !== "pass" ||
          review.code_hash !== candidate.code_hash ||
          w.code_hash !== candidate.code_hash ||
          w.status === "reviewing"
        )
          fail(
            "Request implementation review before the full experiment",
            "review_required",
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
        if (
          m.research.limits.max_parallel_evaluations !== null &&
          all.filter((e) =>
            ["starting", "running", "unknown"].includes(e.status),
          ).length >= m.research.limits.max_parallel_evaluations
        )
          fail("Execution capacity full", "capacity_full");
        const runNumber =
          all
            .filter((e) => e.worker_id === workerId)
            .reduce((max, e) => Math.max(max, e.run_number), 0) + 1;
        const output = join(
          w.worktree,
          w.record_directory,
          "run-" + String(runNumber),
        );
        const evaluation: Evaluation = {
          evaluation_id: id(),
          research_id: this.researchId,
          worker_id: workerId,
          run_number: runNumber,
          output_directory: output,
          candidate_commit: candidate.commit,
          code_hash: candidate.code_hash,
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
        const research = this.research(),
          baseline = this.store.setting<InputFingerprints>(
            "inputs:" + this.researchId,
          );
        if (research.task.evaluation.inputs.length && !baseline)
          fail("Evaluation input baseline is missing");
        await verifyInputs(research.task, worker.worktree, baseline);
        const c = await this.candidate(worker.worker_id);
        if (c.code_hash !== evaluation.code_hash)
          fail("Code changed during execution");
        metrics = readMetrics(
          await readFile(
            await safePath(
              worker.worktree,
              join(evaluation.output_directory, "metrics.json"),
            ),
            "utf8",
          ),
          this.research(),
        );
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
            m.research.state_seq + 1,
            e.log_path,
            finalLogBytes,
          );
        const w = this.store.worker(this.researchId, e.worker_id);
        if (!TERMINAL_WORKERS.has(w.status)) w.status = "running";
        this.store.saveWorker(m, w);
        return e;
      },
      requestId,
      fingerprint,
    );
  }
  async complete(workerId: string, session: SessionRef, requestId: string) {
    const fingerprint = hash(JSON.stringify({ workerId }));
    const previous = this.store.replay<string>(
      this.researchId,
      "result_recorded",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const w = this.store.worker(this.researchId, workerId);
    if (w.status !== "running" || w.final_commit !== null)
      fail("Worker is not active or already submitted a result");
    const candidate = await this.candidate(workerId);
    const reportPath = w.record_directory + "/report.md";
    const report = await committedRecord(this.research().task, w, "report.md");
    if (report.commit !== candidate.commit)
      fail("Worker HEAD changed while validating completion");
    const resultFile = await committedRecord(
      this.research().task,
      w,
      "result.json",
    );
    if (
      report.commit !== candidate.commit ||
      resultFile.commit !== candidate.commit
    )
      fail("Worker HEAD changed while validating completion");
    const evaluations = this.store.evaluations(this.researchId, workerId);
    const result = await validateResult(
      resultFile.text,
      this.research(),
      w,
      candidate,
      evaluations,
    );
    const evidenceFingerprint = hash(JSON.stringify(evaluations));
    const review = this.store.reviews(this.researchId, workerId).at(-1);
    if (
      !review ||
      review.verdict !== "pass" ||
      review.code_hash !== candidate.code_hash ||
      w.code_hash !== candidate.code_hash
    )
      fail("Latest implementation review must pass on this code");
    if (!report.text.trim()) fail("Report is empty");
    return this.store.mutate(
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
        const latestReview = this.store
          .reviews(this.researchId, workerId)
          .at(-1);
        if (
          latestReview?.review_id !== review.review_id ||
          latestReview.verdict !== "pass" ||
          latestReview.code_hash !== candidate.code_hash ||
          worker.code_hash !== candidate.code_hash
        )
          fail("Implementation review changed while validating the report");
        Object.assign(worker, {
          final_commit: report.commit,
          report_path: reportPath,
          metrics: { primary: result.primary, auxiliary: result.auxiliary },
          session,
        });
        this.store.saveWorker(m, worker);
        return reportPath;
      },
      requestId,
      fingerprint,
    );
  }
  closeWorker(workerId: string, session: SessionRef, requestId: string) {
    return this.store.mutate(
      this.researchId,
      "worker_completed",
      (m) => {
        const w = this.store.worker(this.researchId, workerId);
        if (
          !w.final_commit ||
          !w.metrics ||
          !w.report_path ||
          w.status !== "running"
        )
          fail("Worker has not recorded a result");
        Object.assign(w, {
          session,
          status: "completed",
          completed_at: Date.now(),
          completed_seq: m.research.state_seq + 1,
        });
        this.store.saveWorker(m, w);
        this.notify(
          m,
          "Worker " +
            workerId +
            " completed. Report: " +
            w.final_commit +
            ":" +
            w.report_path +
            "\nMetrics: " +
            JSON.stringify(w.metrics) +
            "\nRead the report for observations and optional next ideas.",
          "result",
          workerId,
        );
        this.settle(m);
        return {};
      },
      requestId,
      hash(workerId),
    );
  }
  async refresh(handoffPath: string, requestId: string, actor: Actor) {
    this.verify(actor, ["researcher"]);
    const fingerprint = hash(JSON.stringify({ handoffPath }));
    const previous = this.store.replay<{ accepted: boolean }>(
      this.researchId,
      "researcher_refresh_requested",
      requestId,
      fingerprint,
    );
    if (previous) return previous;
    const path = await safePath(this.research().directory, handoffPath);
    const text = await readFile(path, "utf8");
    if (!text.trim()) fail("Handoff is empty");
    if (text.length > 40000) fail("Shorten the handoff before refreshing");
    return this.store.mutate(
      this.researchId,
      "researcher_refresh_requested",
      (m) => {
        this.verify(actor, ["researcher"]);
        m.research.researcher_status = "refresh_pending";
        this.notify(
          m,
          "Fresh research handoff (" + hash(text) + "):\n" + text,
          "handoff",
        );
        return { accepted: true };
      },
      requestId,
      fingerprint,
    );
  }
  frontier(asOf?: number) {
    const snap = this.store.snapshot(this.researchId, asOf);
    return paretoFront(snap.workers, snap.research.task.primary);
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

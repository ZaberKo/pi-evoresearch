import { readMetrics } from "../evaluation/metrics.js";
import { validateResult } from "../evaluation/result.js";
import { parseReviewResult } from "../roles/review.js";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Worker,
  InboxMessage,
  SessionRef,
  DispatchSource,
  Review,
  Evaluation,
  Metrics,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { Store, type Mutation } from "../store/index.js";
import { id, hash, fail, errorMessage } from "../util.js";
import { safePath, git, validateCandidate, committedRecord } from "../git.js";
import {
  executionProcessState,
  inspectProcessGroup,
} from "../resources/process-group.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
/** Returned by complete_worker once the result is recorded. */
export interface CompletionRecord {
  worker_id: string;
  branch: string;
  worktree: string;
  record_directory: string;
  final_commit: string;
  report_path: string;
  result_path: string;
  selected_runs: number[];
  metrics: Metrics;
}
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
            " must be completed with a final session; current status: " +
            parent.status +
            ". Inspect get_worker, choose a completed parent, or use null for baseline.",
        );
      try {
        parentCommit = (
          await git(research.task.repo, [
            "rev-parse",
            "--verify",
            "refs/heads/" + parent.branch + "^{commit}",
          ])
        ).trim();
      } catch {
        fail(
          "Parent branch " +
            parent.branch +
            " is missing. Restore it at the completed commit " +
            parent.final_commit +
            ", or choose another completed parent.",
        );
      }
      // Read the branch once on acceptance. Additional empty commits are harmless;
      // changed code or evidence would no longer match the completed result/session.
      const [completedTree, currentTree] = await Promise.all([
        git(research.task.repo, ["rev-parse", parent.final_commit + "^{tree}"]),
        git(research.task.repo, ["rev-parse", parentCommit + "^{tree}"]),
      ]);
      if (completedTree !== currentTree)
        fail(
          "Parent branch " +
            parent.branch +
            " changed after completion. Restore its completed code and evidence, or use another parent; unmeasured changes cannot inherit the old result.",
        );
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
            m.research.accepted_proposals >= l.max_proposals) ||
          (l.max_walltime !== null &&
            now - m.research.created_at >= l.max_walltime * 1000)
        )
          fail(
            "Research budget exhausted. No proposal was accepted. Wait for the user to update limits and resume; do not retry unchanged.",
            "budget_exhausted",
          );
        if (
          l.max_workers !== null &&
          this.store
            .workers(this.researchId)
            .filter((w) => !TERMINAL_WORKERS.has(w.status)).length >=
            l.max_workers
        )
          fail(
            "Worker capacity full (max_workers=" +
              research.limits.max_workers +
              "). No proposal was accepted. Wait for an active Worker to finish, then retry.",
            "capacity_full",
          );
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
  resume(requestId?: string, task?: import("../protocol/index.js").TaskSpec) {
    return this.store.mutate(
      this.researchId,
      "resumed",
      (m) => {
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
          (task.repo !== m.research.task.repo ||
            task.comparison_hash !== m.research.task.comparison_hash)
        )
          fail(
            "resume task must preserve base_branch, repository, the research spec and the task text apart from limits. Change only limits; use start for a different research.",
          );
        const l = task?.limits ?? m.research.limits;
        if (
          !retryOnly &&
          ((l.max_proposals !== null &&
            m.research.accepted_proposals >= l.max_proposals) ||
            (l.max_walltime !== null &&
              Date.now() - m.research.created_at >= l.max_walltime * 1000))
        )
          fail(
            "Research budget is exhausted. Increase or remove the exhausted max_proposals/max_walltime in the task, then use /evoresearch resume <task.md>; used totals are not reset.",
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
              (m.research.state_seq + 1),
            {
              path: task.path,
              raw: task.raw,
              hash: task.hash,
              before,
              limits: task.limits,
            },
          );
          limitsMessage =
            " Task limits updated. Before: " +
            JSON.stringify(before) +
            "; now: " +
            JSON.stringify(task.limits) +
            ". Used totals and baseline are unchanged.";
        }
        let retryMessage = "";
        if (retryResearcher) {
          const previous = {
            old_epoch: m.research.researcher_epoch,
            old_session: m.research.researcher_session,
            reason: m.research.last_error ?? "Researcher failed",
          };
          this.store.setSetting(
            "researcher_recovery:" +
              this.researchId +
              ":" +
              (previous.old_epoch + 1),
            previous,
          );
          // Reuse refresh scheduling: the old role must finish cleanup before
          // the Supervisor increments the epoch and creates a fresh session.
          m.research.researcher_status = "refresh_pending";
          m.research.last_error = null;
          retryMessage =
            " The user requested a fresh Researcher after failure: " +
            previous.reason +
            (previous.old_session
              ? " Previous native session: " +
                previous.old_session.path +
                "; leaf " +
                String(previous.old_session.leaf_id) +
                "."
              : "") +
            " Rebuild from durable facts; do not replay unfinished tools. Accepted Workers are unchanged.";
        }
        if (!retryOnly) {
          m.research.status = "running";
          m.research.pause_reason = null;
        }
        this.notify(
          m,
          (retryOnly
            ? "Researcher retry requested. Research state and proposal budgets are unchanged."
            : "Research resumed. Continue proposing work when capacity is available.") +
            limitsMessage +
            retryMessage,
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
        else if (result.verdict === "needs_decision") {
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
        } else w.status = "running";
        this.store.saveWorker(m, w);
        this.settle(m);
        return review;
      },
      requestId,
      fingerprint,
    );
  }
  hasEvaluationCapacity(): boolean {
    const limit = this.research().limits.max_parallel_evaluations;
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
    const candidate = await this.candidate(workerId);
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
        const c = await this.candidate(worker.worker_id);
        if (c.code_hash !== evaluation.code_hash)
          fail("Code changed during execution");
        let raw: string;
        try {
          raw = await readFile(
            await safePath(
              worker.worktree,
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
              join(worker.record_directory, "run-" + evaluation.run_number) +
              "; this execution owns that run directory, so pass it to the evaluator's output-directory argument",
          );
        }
        metrics = readMetrics(raw, this.research());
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
  ) {
    const fingerprint = hash(JSON.stringify({ workerId }));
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
          ". Inspect get_worker; wait for running work/review, and do not resubmit a recorded result.",
      );
    if (typeof reportText !== "string" || !reportText.trim())
      fail(
        "complete_worker requires the report Markdown as its `report` argument: implementation, code version, selected and excluded runs, evidence paths, results and observations.",
      );
    if (reportText.length > 200000)
      fail(
        "Report exceeds 200000 characters. Keep detailed evidence as committed files and reference their paths.",
      );
    // Implementation, result.json and run evidence must already be committed
    // and valid before anything is written: a rejected result leaves the
    // branch untouched.
    const candidate = await this.candidate(workerId);
    const review = this.store.reviews(this.researchId, workerId).at(-1);
    if (
      !review ||
      review.verdict !== "pass" ||
      review.code_hash !== candidate.code_hash ||
      w.code_hash !== candidate.code_hash
    )
      fail(
        "Latest implementation review must pass on this code. Call request_review(), fix findings, then commit and rerun the final implementation before complete_worker().",
      );
    const resultFile = await committedRecord(
      this.research().task,
      w,
      "result.json",
    );
    if (resultFile.commit !== candidate.commit)
      fail(
        "Worker HEAD changed while validating completion. Finish concurrent edits/commits, then retry complete_worker() against a stable HEAD.",
      );
    const evaluations = this.store.evaluations(this.researchId, workerId);
    const result = await validateResult(
      resultFile.text,
      this.research(),
      w,
      candidate,
      evaluations,
    );
    const evidenceFingerprint = hash(JSON.stringify(evaluations));
    // Only now write the report into the Worker's own record directory and
    // commit it on top of the validated commit.
    const reportPath = w.record_directory + "/report.md";
    await writeFile(
      await safePath(w.worktree, reportPath, false),
      reportText.replace(/\r\n/g, "\n").replace(/\n?$/, "\n"),
    );
    await git(w.worktree, ["add", "--", reportPath]);
    if (
      (await git(w.worktree, ["status", "--porcelain", "--", reportPath])).trim()
    )
      await git(w.worktree, [
        ...(await this.commitIdentity(w.worktree)),
        "commit",
        "--quiet",
        "--only",
        "-m",
        "Record report for Worker " + workerId,
        "--",
        reportPath,
      ]);
    const final = await this.candidate(workerId);
    const report = await committedRecord(this.research().task, w, "report.md");
    const changed = (
      await git(w.worktree, [
        "diff",
        "--name-only",
        "-z",
        candidate.commit,
        final.commit,
        "--",
      ])
    )
      .split("\0")
      .filter(Boolean);
    if (
      report.commit !== final.commit ||
      final.code_hash !== candidate.code_hash ||
      changed.some((p) => p !== reportPath)
    )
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
        return {
          worker_id: workerId,
          branch: worker.branch,
          worktree: worker.worktree,
          record_directory: worker.record_directory,
          final_commit: report.commit,
          report_path: reportPath,
          result_path: worker.record_directory + "/result.json",
          selected_runs: result.selected_runs,
          metrics: { primary: result.primary, auxiliary: result.auxiliary },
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
            " completed. Worktree: " +
            w.worktree +
            "\nReport: " +
            w.final_commit +
            ":" +
            w.report_path +
            " (" +
            w.worktree +
            "/" +
            w.report_path +
            ")\nMetrics: " +
            JSON.stringify(w.metrics) +
            "\nRead the report for observations, additional measurements and optional next ideas.",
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
    const path = await safePath(this.research().directory, handoffPath).catch(
      (error) =>
        fail(
          "handoff_path must name an existing Markdown file inside " +
            this.research().directory +
            ". Write it there before refresh_researcher. Details: " +
            errorMessage(error),
        ),
    );
    const text = await readFile(path, "utf8");
    if (!text.trim())
      fail(
        "Handoff is empty: " +
          path +
          ". Write the current research conclusions, pending work and next steps in that Markdown file, then retry refresh_researcher.",
      );
    if (text.length > 40000)
      fail(
        "Handoff " +
          path +
          " exceeds 40000 characters (received " +
          text.length +
          "). Shorten it and keep detailed evidence as paths, then retry refresh_researcher.",
      );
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
    return paretoFront(resultPoints(snap), snap.research.task.primary);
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

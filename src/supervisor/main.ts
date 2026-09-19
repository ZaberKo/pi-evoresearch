import { researchError } from "../research-error.js";
import { researchTask } from "../task/index.js";
import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import { events, requests, settings } from "../store/schema.js";
import { parseReviewResult } from "../roles/review.js";
import { readFile, stat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Store } from "../store/index.js";
import { ResearchService, type Actor } from "./service.js";
import { startServer } from "../server/index.js";
import { createWorktree, safePath } from "../git.js";
import {
  atomicWrite,
  id,
  processIdentity,
  sleep,
  errorMessage,
  errorCode,
  fail,
  hash,
} from "../util.js";
import {
  TERMINAL_WORKERS,
  type Role,
  type SessionRef,
  type Review,
  type Evaluation,
} from "../protocol/index.js";
import { LLMScheduler } from "../llm/index.js";
import {
  openRecordedSession,
  assertClosedBranch,
  completeLaunchSnapshot,
} from "../pi/context.js";
import { runRole, type RunnerOptions } from "../runner/main.js";
import type { ResearchSession } from "../pi/session.js";
import { ProcessGuard } from "../resources/process-guard.js";

export interface Runtime {
  role: Role;
  worker_id?: string;
  request_id?: string;
  nonce: string;
  token: string;
  epoch: number;
  pid: number | null;
  start: string | null;
  launched_at: number;
  done?: boolean;
  error?: string;
  session?: SessionRef;
  candidate_commit?: string;
  code_hash?: string;
  result?: unknown;
}
const PENDING = Symbol("pending");
export interface SupervisorOptions {
  onReady?: () => void;
  shellGuard?: ProcessGuard;
  runRole?: (options: RunnerOptions) => Promise<void>;
}
interface LiveRole {
  target: string;
  controller: AbortController;
  promise: Promise<void>;
  session?: ResearchSession;
}
export class Supervisor {
  readonly service: ResearchService;
  private closing = false;
  private inflight = new Set<string>();
  private completedLaunchSnapshots = new Set<string>();
  private admittingEvaluation = false;
  private roles = new Map<string, LiveRole>();
  private retired = false;
  private guard?: ProcessGuard;
  private stopDeadline = Infinity;
  private guardClosing?: Promise<void>;
  /** Handles are local references, never JSONL copies or remote UI proxies. */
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
  stop(timeoutMs = 5000): void {
    this.closing = true;
    this.stopDeadline = Math.min(this.stopDeadline, Date.now() + timeoutMs);
    for (const role of this.roles.values()) role.controller.abort();
    if (!this.guardClosing && this.guard)
      this.guardClosing = this.guard.close().catch(() => {});
  }
  private requireOpen() {
    if (this.closing) fail("Research is shutting down; no new work can start");
  }
  constructor(
    readonly store: Store,
    readonly researchId: string,
    private readonly options: SupervisorOptions = {},
  ) {
    this.service = new ResearchService(store, researchId);
  }
  private key(target: string) {
    return "runtime:" + this.researchId + ":" + target;
  }
  private runtime(target: string) {
    return this.store.setting<Runtime>(this.key(target));
  }
  private save(target: string, value: Runtime) {
    this.store.setSetting(this.key(target), value);
  }
  private runtimes(): { target: string; runtime: Runtime }[] {
    return this.store.orm
      .select()
      .from(settings)
      .where(like(settings.key, this.key("%")))
      .all()
      .map((row) => ({
        target: row.key.slice(this.key("").length),
        runtime: row.data as Runtime,
      }));
  }

  private forActor(
    actor: Actor,
    allowDone = false,
  ): { target: string; runtime: Runtime } {
    const match = this.runtimes().find(
      ({ runtime }) =>
        runtime.role === actor.role &&
        runtime.token === actor.token &&
        runtime.nonce === actor.nonce &&
        runtime.worker_id === actor.worker_id,
    );
    if (!actor.nonce || !match || (!allowDone && match.runtime.done))
      fail("Runner capability or launch nonce is stale", "forbidden");
    if (actor.role === "researcher" && match.runtime.epoch !== actor.epoch)
      fail("Runner belongs to a previous Researcher epoch", "stale_epoch");
    return match;
  }
  /** A persisted nonce is live only while this manager owns its role task. */
  private async alive(runtime: Runtime): Promise<boolean> {
    return this.roles.has(runtime.nonce);
  }
  private async launch(
    role: Role,
    workerId?: string,
    requestId?: string,
    reviewCandidate?: { commit: string; code_hash: string },
  ) {
    this.requireOpen();
    const target =
      role === "researcher"
        ? "researcher"
        : role === "worker"
          ? workerId!
          : "review:" + requestId;
    const previous = this.runtime(target);
    if (previous && (await this.alive(previous))) {
      return;
    }
    const token =
      role === "worker"
        ? this.store.worker(this.researchId, workerId!).runner_token
        : this.store.issueToken(this.researchId, role, workerId ?? null);
    if (role === "reviewer" && !reviewCandidate)
      fail(
        "Reviewer launch requires the worktree candidate captured at request_review()",
      );
    const runtime: Runtime = {
      role,
      worker_id: workerId,
      request_id: requestId,
      nonce: id(),
      token,
      epoch: this.service.research().researcher_generation,
      pid: null,
      start: null,
      launched_at: Date.now(),
      ...(role === "reviewer"
        ? {
            candidate_commit: reviewCandidate!.commit,
            code_hash: reviewCandidate!.code_hash,
          }
        : {}),
    };
    const controller = new AbortController();
    const live: LiveRole = { target, controller, promise: Promise.resolve() };
    this.roles.set(runtime.nonce, live);
    this.save(target, runtime);
    const identity = await processIdentity(process.pid);
    if (this.closing) {
      this.roles.delete(runtime.nonce);
      this.requireOpen();
    }
    runtime.pid = process.pid;
    runtime.start = identity;
    this.save(target, runtime);
    live.promise = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) return;
        return (this.options.runRole ?? runRole)({
          role,
          researchId: this.researchId,
          dbPath: this.store.path,
          workerId,
          reviewRequestId: requestId,
          nonce: runtime.nonce,
          token,
          agentDir: dirname(dirname(this.store.path)),
          signal: controller.signal,
          shellGuard: this.guard ?? this.options.shellGuard,
          onSession: (session) => {
            live.session = session;
          },
        });
      })
      .catch(async (error) => {
        if (this.retired || this.closing) return;
        const current = this.runtime(target);
        if (!current || current.nonce !== runtime.nonce || current.done) return;
        const message = errorMessage(error);
        if (role === "reviewer") await this.endReview(target, current, message);
        else {
          this.save(target, { ...current, done: true, error: message });
          if (role === "worker")
            this.service.workerProblem(
              workerId!,
              message,
              "failed",
              "worker",
              "run",
            );
          else
            this.store.mutate(this.researchId, "researcher_failed", (m) => {
              m.research.researcher_status = "failed";
              m.research.last_error = researchError(
                "researcher",
                "run",
                message,
              );
              return {};
            });
        }
      })
      .finally(() => {
        this.roles.delete(runtime.nonce);
      });
    // Catch storage/reporting failures as well: one role must not crash the host.
    void live.promise.catch(() => {});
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
    const handle = await open(file, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) fail("Native session must be a file");
      const headerBuffer = Buffer.alloc(Math.min(info.size, 65536));
      const { bytesRead } = await handle.read(
        headerBuffer,
        0,
        headerBuffer.length,
        0,
      );
      let header: { type?: string; id?: string; cwd?: string };
      try {
        header = JSON.parse(
          headerBuffer.subarray(0, bytesRead).toString("utf8").split("\n")[0]!,
        );
      } catch {
        fail("Invalid native Pi session header");
      }
      const cwd =
        actor.role === "researcher"
          ? this.service.research().directory
          : this.store.worker(this.researchId, actor.worker_id!).worktree_path;
      if (
        header.type !== "session" ||
        header.id !== session.session_id ||
        !header.cwd ||
        (await realpath(header.cwd)) !== (await realpath(cwd))
      )
        fail("Native session belongs to another role or worktree");
      const manager = openRecordedSession(
        session,
        cwd,
        join(dirname(dirname(this.store.path)), "sessions"),
        false,
      );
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
      return info;
    } finally {
      await handle.close();
    }
  }
  private async session(
    actor: Actor,
    session: SessionRef,
    pid?: number,
    start?: string,
  ) {
    this.forActor(actor, true);
    const target =
      actor.role === "researcher" ? "researcher" : actor.worker_id!;
    const info = await this.validateSession(actor, session);
    this.store.mutate(this.researchId, "session_updated", (m) => {
      this.service.verify(actor, [actor.role]);
      const currentBinding = this.forActor(actor, true);
      if (actor.role === "researcher") {
        m.research.researcher_session = session;
        m.research.researcher_status = ["refresh_pending", "failed"].includes(
          m.research.researcher_status,
        )
          ? m.research.researcher_status
          : "ready";
      } else if (actor.role === "worker") {
        const w = this.store.worker(this.researchId, target);
        if (
          TERMINAL_WORKERS.has(w.status) &&
          JSON.stringify(w.session) !== JSON.stringify(session)
        )
          fail("Completed Worker context is immutable");
        w.session = session;
        this.store.saveWorker(m, w);
      }
      this.store.watermark(
        this.researchId,
        actor.role === "reviewer" ? "reviewer:" + target : target,
        m.research.state_version + 1,
        session.file_path,
        info.size,
      );
      this.save(currentBinding.target, {
        ...currentBinding.runtime,
        session,
        ...(pid ? { pid, start: start ?? null } : {}),
      });
      return {};
    });
    if (actor.role === "researcher")
      for (const worker of this.store.workers(this.researchId)) {
        if (worker.researcher_session_snapshot?.file_path === session.file_path)
          this.finalizeResearcherSnapshot(worker.worker_id);
      }
  }
  private finalizeResearcherSnapshot(workerId: string): boolean {
    const worker = this.store.worker(this.researchId, workerId);
    const initial = worker.researcher_session_snapshot;
    if (!initial || this.completedLaunchSnapshots.has(initial.branch_hash))
      return true;
    const complete = completeLaunchSnapshot(
      initial,
      this.service.research().directory,
      join(dirname(dirname(this.store.path)), "sessions"),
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
  private async endReview(target: string, runtime: Runtime, error: string) {
    const accepted = runtime.session
      ? this.store
          .reviews(this.researchId, runtime.worker_id)
          .find(
            (review) =>
              review.session?.session_id === runtime.session!.session_id &&
              review.candidate_commit === runtime.candidate_commit &&
              review.code_hash === runtime.code_hash,
          )
      : undefined;
    if (accepted) {
      const row = this.store.orm
        .select({ seq: events.seq })
        .from(events)
        .where(
          and(
            eq(events.research_id, this.researchId),
            sql`json_extract(${events.data}, '$.effects.review.entity_id') = ${accepted.review_id}`,
          ),
        )
        .orderBy(desc(events.seq))
        .limit(1)
        .get()!;
      const response = { result: accepted, seq: row.seq, duplicate: true };
      this.save(target, { ...runtime, done: true, result: response });
      this.store.finish(runtime.request_id!, response);
      return;
    }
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
    this.store.finish(runtime.request_id!, null, error, "review_ended");
  }
  private async cancelEvaluationRequest(
    actor: Actor,
    beginId: unknown,
    requestId: string,
  ) {
    this.authorized(actor, "worker");
    if (typeof beginId !== "string" || !beginId)
      fail("Missing execution request ID");
    const row = this.store.mailboxRequest(beginId);
    if (
      !row ||
      row.research_id !== this.researchId ||
      row.target !== "supervisor" ||
      row.method !== "begin_evaluation"
    )
      fail("Unknown execution request");
    const original = JSON.parse(row.args) as {
      actor: Actor;
      worker_id?: string;
      command: string;
    };
    if (
      original.actor.token !== actor.token ||
      original.actor.nonce !== actor.nonce ||
      original.actor.worker_id !== actor.worker_id
    )
      fail("Cannot cancel another runner execution request", "forbidden");
    this.store.mutate(
      this.researchId,
      "evaluation_cancel_requested",
      () => {
        this.store.setSetting(
          "evaluation_cancelled:" + this.researchId + ":" + beginId,
          { worker_id: actor.worker_id, request_id: requestId },
        );
        this.store.finish(
          beginId,
          null,
          "Execution request cancelled before shell start",
          "request_cancelled",
        );
        return { cancelled: true, begin_request_id: beginId };
      },
      requestId,
      hash(beginId),
    );
    const accepted = this.store.replay<Evaluation>(
      this.researchId,
      "evaluation_started",
      beginId,
      hash(
        JSON.stringify({
          workerId: actor.worker_id,
          command: original.command,
        }),
      ),
    );
    if (accepted) {
      const e = this.store.evaluation(
        this.researchId,
        accepted.result.evaluation_id,
      );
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
    const binding = this.forActor(
      actor,
      ["review_result", "close_worker", "failed", "session"].includes(method),
    );
    const workerId = actor.worker_id;
    switch (method) {
      case "register": {
        if (
          !Number.isSafeInteger(a.pid) ||
          a.pid <= 0 ||
          typeof a.process_start !== "string" ||
          !a.process_start ||
          (await processIdentity(a.pid)) !== a.process_start
        )
          fail("Runner identity does not match a live process");
        this.service.verify(actor, [actor.role]);
        // Identity lookup yields: revalidate the nonce after it completes.
        const currentBinding = this.forActor(actor);
        if (
          a.pid !== process.pid ||
          !this.roles.has(currentBinding.runtime.nonce)
        )
          fail("Session was not launched by this research manager");
        if (
          currentBinding.runtime.pid !== null &&
          (currentBinding.runtime.pid !== a.pid ||
            (currentBinding.runtime.start !== null &&
              currentBinding.runtime.start !== a.process_start))
        )
          fail("Runner already registered to a different process");
        this.save(currentBinding.target, {
          ...currentBinding.runtime,
          pid: a.pid,
          start: a.process_start,
        });
        if (a.session)
          await this.session(actor, a.session, a.pid, a.process_start);
        if (
          (a.actual_model !== null && typeof a.actual_model !== "string") ||
          (a.actual_thinking !== null && typeof a.actual_thinking !== "string")
        )
          fail("Invalid actual model information");
        this.store.mutate(
          this.researchId,
          "role_registered",
          (m) => {
            this.service.verify(actor, [actor.role]);
            this.forActor(actor);

            this.store.setSetting(
              "model:" +
                this.researchId +
                ":" +
                actor.role +
                ":" +
                (workerId ?? actor.epoch),
              { model: a.actual_model, thinking: a.actual_thinking },
            );
            return {};
          },
          requestId,
        );

        return {};
      }
      case "model_changed": {
        if (
          typeof a.model !== "string" ||
          !/^[^/]+\/.+$/.test(a.model) ||
          typeof a.thinking !== "string"
        )
          fail("Invalid role model information");
        return this.store.mutate(
          this.researchId,
          "role_model_changed",
          (m) => {
            this.service.verify(actor, [actor.role]);
            this.forActor(actor);

            return {};
          },
          requestId,
        );
      }
      case "session":
        await this.session(actor, a.session);
        return {};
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
      case "request_review": {
        this.authorized(actor, "worker", a.worker_id ?? workerId);
        const target = "review:" + requestId,
          existing = this.runtime(target);
        if (existing) {
          if (existing.worker_id !== workerId)
            fail("Review request belongs to another Worker", "forbidden");
          if (existing.done) {
            if (existing.result) return existing.result;
            fail(existing.error ?? "Review already ended", "review_ended");
          }
          if (!(await this.alive(existing)))
            await this.endReview(
              target,
              existing,
              "Reviewer exited before returning feedback; request a fresh review",
            );
          return PENDING;
        }
        const w = this.store.worker(this.researchId, workerId!);
        if (
          TERMINAL_WORKERS.has(w.status) ||
          w.final_commit !== null ||
          w.status === "evaluating"
        )
          fail(
            "request_review cannot run while Worker status is " +
              w.status +
              " or after a result has been submitted. Finish the current execution first; use get_worker to inspect its state.",
          );
        for (const item of this.runtimes().filter(
          (item) =>
            item.runtime.role === "reviewer" &&
            item.runtime.worker_id === workerId &&
            !item.runtime.done,
        )) {
          if (await this.alive(item.runtime))
            fail(
              "Review already pending; wait for its result before requesting another review. Use get_worker to inspect review status.",
            );
          await this.endReview(
            item.target,
            item.runtime,
            "Previous Reviewer exited before feedback",
          );
        }
        if (!this.finalizeResearcherSnapshot(workerId!)) {
          const researcher = this.runtime("researcher");
          if (
            researcher?.done ||
            ["failed", "stopped"].includes(
              this.service.research().researcher_status,
            )
          )
            fail(
              "Researcher ended before the launch tool results were saved. Restore the recorded Researcher session and finish the launch batch before requesting review.",
              "incomplete_launch_snapshot",
            );
          return PENDING;
        }
        const candidate = await this.service.candidate(workerId!, true);
        // Another request may have claimed this Worker while candidate files were read.
        if (
          this.runtimes().some(
            (item) =>
              item.runtime.role === "reviewer" &&
              item.runtime.worker_id === workerId &&
              !item.runtime.done,
          )
        )
          fail(
            "Review already pending; wait for its result before requesting another review. Use get_worker to inspect review status.",
          );
        this.store.mutate(this.researchId, "review_requested", (m) => {
          this.forActor(actor);
          const current = this.store.worker(this.researchId, workerId!);
          if (
            TERMINAL_WORKERS.has(current.status) ||
            current.final_commit !== null ||
            current.status === "evaluating" ||
            this.store
              .evaluations(this.researchId, workerId!)
              .some((e) =>
                ["starting", "running", "unknown"].includes(e.status),
              )
          )
            fail(
              "request_review cannot run while Worker status is " +
                current.status +
                " or after a result has been submitted. Finish the current execution first; use get_worker to inspect its state.",
            );
          this.store.saveWorker(m, {
            ...current,
            status: "reviewing",
            candidate_commit: candidate.commit,
          });
          return {};
        });
        try {
          await this.launch("reviewer", workerId, requestId, candidate);
        } catch (error) {
          this.service.workerProblem(
            workerId!,
            errorMessage(error),
            "running",
            "supervisor",
            "start_reviewer",
          );
          throw error;
        }
        return PENDING;
      }
      case "review_result": {
        this.authorized(actor, "reviewer", workerId);
        const original = a.review_request_id;
        if (
          typeof original !== "string" ||
          binding.runtime.request_id !== original
        )
          fail("Review capability does not match request", "forbidden");
        const result = parseReviewResult(a.result);
        if (!a.session) fail("Reviewer final native session is required");
        await this.validateSession(actor, a.session);
        const accepted = await this.service.acceptReview(
          workerId!,
          {
            ...result,
            candidate_commit: binding.runtime.candidate_commit!,
            code_hash: binding.runtime.code_hash!,
            session: a.session,
          },
          requestId,
        );
        this.save(binding.target, {
          ...binding.runtime,
          session: a.session,
          done: true,
          result: accepted,
        });
        this.store.finish(original, accepted);
        return {};
      }
      case "begin_evaluation":
        this.authorized(actor, "worker", a.worker_id);
        if (
          this.store.setting(
            "evaluation_cancelled:" + this.researchId + ":" + requestId,
          )
        )
          fail(
            "Execution request cancelled before shell start",
            "request_cancelled",
          );
        // Leave the original mailbox request pending. Admission is serialized
        // by pump(), so later requests cannot overtake this queue head.
        if (!this.service.hasEvaluationCapacity()) return PENDING;
        try {
          return await this.service.beginEvaluation(
            workerId!,
            a.command,
            requestId,
            () => {
              this.requireOpen();
              this.forActor(actor);
            },
          );
        } catch (error) {
          // The limit can be lowered while candidate validation awaits I/O.
          if (errorCode(error) === "capacity_full") return PENDING;
          throw error;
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
        if ((await processIdentity(a.pid)) !== a.process_start)
          fail("Execution is not a live registered process");
        return this.service.evaluationProcess(
          a.evaluation_id,
          a.pid,
          a.process_start,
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
      case "acknowledge":
        this.authorized(actor, "researcher");
        return this.service.acknowledge(a.message_ids, actor, requestId);
      case "failed": {
        // A repeated failure during cleanup must not cancel an accepted retry.
        if (binding.runtime.done) return {};
        const error = String(a.error ?? "Agent failed");
        if (actor.role === "researcher")
          this.store.mutate(this.researchId, "researcher_failed", (m) => {
            m.research.researcher_status = "failed";
            m.research.last_error = researchError("researcher", "run", error);
            return {};
          });
        else if (actor.role === "worker")
          this.service.workerProblem(
            workerId!,
            error,
            "failed",
            "worker",
            "run",
          );
        else await this.endReview(binding.target, binding.runtime, error);
        this.save(binding.target, {
          ...this.runtime(binding.target)!,
          done: true,
          error,
        });
        return {};
      }
      default:
        fail("Unknown runner operation");
    }
  }
  private pump() {
    for (const item of this.store.pending(this.researchId, "supervisor")) {
      if (this.inflight.has(item.id)) continue;
      const admission = item.method === "begin_evaluation";
      if (admission && this.admittingEvaluation) continue;
      if (admission) this.admittingEvaluation = true;
      this.inflight.add(item.id);
      void Promise.resolve()
        .then(() => this.dispatch(item.id, item.method, JSON.parse(item.args)))
        .then(
          (result) => {
            if (!this.retired && result !== PENDING)
              this.store.finish(item.id, result);
          },
          (error) => {
            if (!this.retired)
              this.store.finish(
                item.id,
                null,
                errorMessage(error),
                errorCode(error),
              );
          },
        )
        .finally(() => {
          this.inflight.delete(item.id);
          if (admission) this.admittingEvaluation = false;
        })
        .catch((error) => {
          if (this.retired) return;
          try {
            this.store.mutate(this.researchId, "supervisor_error", (m) => {
              m.research.last_error = researchError(
                "supervisor",
                "dispatch",
                error,
              );
              return {};
            });
          } catch {}
          this.stop();
        });
    }
  }
  private async schedule() {
    if (this.closing) return;
    let researcher = this.runtime("researcher");
    const observedLive =
      researcher && !researcher.done && (await this.alive(researcher));
    // The probe yields to RPCs: a failure, refresh or final session may have committed.
    const research = this.service.research();
    researcher = this.runtime("researcher");
    const live = observedLive && researcher && !researcher.done;
    const researcherFinishing = researcher && this.roles.has(researcher.nonce);
    if (
      !live &&
      !researcherFinishing &&
      research.researcher_status === "refresh_pending"
    ) {
      this.store.mutate(this.researchId, "researcher_refreshed", (m) => {
        const refreshKey =
          "researcher_refresh:" +
          this.researchId +
          ":" +
          (m.research.researcher_generation + 1);
        if (this.store.setting(refreshKey)) {
          if (!m.research.researcher_session)
            throw new Error(
              "Refresh requires the final Researcher session reference.",
            );
          this.store.setSetting(refreshKey, {
            source: m.research.researcher_session,
          });
        }
        m.research.researcher_generation++;
        m.research.researcher_session = null;
        m.research.researcher_status = "starting";
        return {};
      });
      if (researcher) this.save("researcher", { ...researcher, done: true });
    }
    if (
      !live &&
      !researcherFinishing &&
      researcher &&
      !researcher.done &&
      research.researcher_status !== "refresh_pending" &&
      research.researcher_status !== "failed"
    ) {
      // A killed process may leave an unfinished tool interaction. Rebuild a fresh
      // session from durable research facts rather than replaying or fabricating it.
      this.store.mutate(this.researchId, "researcher_recovered", (m) => {
        const oldSession = m.research.researcher_session,
          oldEpoch = m.research.researcher_generation;
        m.research.researcher_generation++;
        m.research.researcher_session = null;
        m.research.researcher_status = "starting";
        const source = {
          old_epoch: oldEpoch,
          old_session: oldSession,
          reason:
            "Researcher session ended without a clean handoff; rebuild context from durable facts and inspect the preserved native session when useful",
        };
        this.store.setSetting(
          "researcher_recovery:" +
            this.researchId +
            ":" +
            m.research.researcher_generation,
          source,
        );
        this.store.saveMessage(m, {
          message_id: id(),
          research_id: this.researchId,
          role: "researcher",
          worker_id: null,
          kind: "researcher_recovered",
          text:
            source.reason +
            (oldSession
              ? "\nPrevious native session: " +
                oldSession.file_path +
                "; leaf " +
                String(oldSession.leaf_id)
              : "") +
            "\nAlready accepted Workers and their budgets remain unchanged.",
          mode: "queue",
          created_at: Date.now(),
          acknowledged_at: null,
          metadata: {
            old_epoch: oldEpoch,
            old_session: oldSession
              ? {
                  path: oldSession.file_path,
                  session_id: oldSession.session_id,
                  leaf_id: oldSession.leaf_id,
                }
              : null,
          },
        });
        return {};
      });
      this.save("researcher", {
        ...researcher,
        done: true,
        error: "Unclean exit; original native session preserved",
      });
    }
    if (
      !live &&
      !researcherFinishing &&
      this.service.research().researcher_status !== "failed"
    )
      await this.launch("researcher");
    for (const item of this.runtimes().filter(
      (item) => item.runtime.role === "reviewer" && !item.runtime.done,
    )) {
      if (!(await this.alive(item.runtime)))
        await this.endReview(
          item.target,
          item.runtime,
          "Reviewer exited before returning feedback",
        );
    }
    for (let worker of this.store.workers(this.researchId)) {
      if (TERMINAL_WORKERS.has(worker.status)) continue;
      const runtime = this.runtime(worker.worker_id);
      if (runtime && !runtime.done && (await this.alive(runtime))) {
        continue;
      }
      worker = this.store.worker(this.researchId, worker.worker_id);
      if (TERMINAL_WORKERS.has(worker.status)) continue;
      if (worker.status === "queued") {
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
          this.service.updateWorker(worker.worker_id, {
            status: "running",
          });
          await this.launch("worker", worker.worker_id);
        } catch (error) {
          if (!this.closing)
            this.service.workerProblem(
              worker.worker_id,
              errorMessage(error),
              "failed",
              "supervisor",
              "start_worker",
            );
        }
      } else if (
        !runtime &&
        !this.store
          .evaluations(this.researchId, worker.worker_id)
          .some((e) => ["starting", "running", "unknown"].includes(e.status))
      ) {
        // Recovery of the prepared->runtime reservation transaction boundary.
        await this.launch("worker", worker.worker_id);
      } else {
        const uncertain = this.store
          .evaluations(this.researchId, worker.worker_id)
          .filter((e) => ["starting", "running", "unknown"].includes(e.status));
        for (const e of uncertain)
          if (e.status !== "unknown")
            this.store.mutate(this.researchId, "execution_unknown", (m) => {
              this.store.saveEvaluation(m, {
                ...e,
                status: "unknown",
                error:
                  "Worker exited; reconcile execution before accepting results",
              });
              return {};
            });
        this.service.workerProblem(
          worker.worker_id,
          uncertain.length
            ? "Worker exited while execution status is uncertain. Execution evidence is preserved; verify whether the process is still alive."
            : "Worker exited before closing its result; its native session is preserved.",
          "needs_decision",
          "supervisor",
          "check_worker_exit",
        );
      }
    }
  }
  private recordInterruption(instance: string): void {
    if (this.service.research().instance_id !== instance) return;
    let failure: unknown;
    try {
      // Each event records at most one entity of each kind. Separate events
      // also let recovery see which interruptions were saved before a crash.
      for (const evaluation of this.store.evaluations(this.researchId)) {
        if (!["starting", "running"].includes(evaluation.status)) continue;
        this.store.mutate(this.researchId, "evaluation_interrupted", (m) => {
          this.store.saveEvaluation(m, {
            ...evaluation,
            status: "unknown",
            error:
              "Pi exited; verify process termination before accepting results",
          });
        });
      }
      for (const worker of this.store.workers(this.researchId)) {
        if (TERMINAL_WORKERS.has(worker.status) || worker.status === "queued")
          continue;
        this.store.mutate(this.researchId, "worker_interrupted", (m) => {
          this.store.saveWorker(m, {
            ...worker,
            status: "needs_decision",
            last_error: {
              source: "supervisor",
              operation: "shutdown",
              occurred_at: new Date().toISOString(),
              message:
                "Pi exited; inspect the preserved session and experiment before resuming",
            },
          });
        });
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      this.store.mutate(this.researchId, "supervisor_detached", (m) => {
        if (m.research.instance_id !== instance) return;
        this.store.orm
          .update(requests)
          .set({ state: "cancelled", ended_at: Date.now() })
          .where(
            and(
              eq(requests.research_id, this.researchId),
              inArray(requests.state, ["active", "queued"]),
            ),
          )
          .run();
        if (failure)
          m.research.last_error = researchError(
            "supervisor",
            "shutdown",
            failure,
          );
        m.research.api_address = null;
        m.research.process_id = null;
        m.research.process_start_identity = null;
      });
    }
  }
  async run() {
    const identity = await processIdentity(process.pid),
      instance = id();
    const observed = this.service.research();
    let occupied = false;
    if (observed.process_id) {
      const actual = await processIdentity(observed.process_id);
      if (actual !== null && observed.process_start_identity !== null)
        occupied = actual === observed.process_start_identity;
      else {
        try {
          process.kill(observed.process_id, 0);
          occupied = true;
        } catch (error) {
          occupied = (error as NodeJS.ErrnoException).code !== "ESRCH";
        }
      }
    }
    this.store.mutate(this.researchId, "supervisor_started", (m) => {
      if (
        m.research.process_id !== observed.process_id ||
        m.research.process_start_identity !== observed.process_start_identity ||
        m.research.instance_id !== observed.instance_id
      )
        fail("Another Pi instance claimed this research; attach again");
      if (occupied)
        fail("This research is already owned by a live Pi instance");
      if (this.closing) fail("Research manager was closed before startup");
      m.research.instance_id = instance;
      m.research.process_id = process.pid;
      m.research.process_start_identity = identity;
      m.research.api_address = null;
      m.research.last_error = null;
      return {};
    });
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      this.guard = this.options.shellGuard ?? new ProcessGuard();
      this.requireOpen();
      await this.service.reconcileExecutions();
      this.requireOpen();
      await this.service.captureLogs(true);
      this.requireOpen();
      server = await startServer(this.store, this.service, {
        devOrigin: process.env.EVORESEARCH_DEV_ORIGIN,
      });
      this.requireOpen();
      this.store.mutate(this.researchId, "supervisor_listening", (m) => {
        m.research.api_address = server!.address;
        return {};
      });
      // A previous owner cannot leave a live in-process Bash caller behind.
      // Preserve old requests for inspection, but never execute their commands
      // after recovery. Existing admitted executions are reconciled separately.
      for (const item of this.store.pending(this.researchId, "supervisor")) {
        if (item.method === "begin_evaluation")
          this.store.finish(
            item.id,
            null,
            "The owning Pi session ended while this experiment was waiting. Inspect the preserved Worker session before retrying.",
            "request_cancelled",
          );
      }
      this.options.onReady?.();
      let lastSchedule = 0,
        lastLogs = 0;
      while (!this.closing) {
        this.pump();
        this.service.checkDeadline();
        if (Date.now() - lastSchedule > 500) {
          lastSchedule = Date.now();
          await this.schedule();
          await this.service.reconcileExecutions();
          await new LLMScheduler(
            this.store,
            this.researchId,
            "supervisor",
          ).reconcile();
        }
        if (Date.now() - lastLogs > 1000) {
          lastLogs = Date.now();
          await this.service.captureLogs();
        }
        await sleep(75);
      }
    } catch (error) {
      if (!this.closing)
        this.store.mutate(this.researchId, "supervisor_error", (m) => {
          if (m.research.instance_id === instance)
            m.research.last_error = researchError("supervisor", "run", error);
          return {};
        });
      throw error;
    } finally {
      this.stop();
      try {
        // Abort requests together, but keep accepting their final records while
        // they drain. No dispatch or evaluation is admitted during this window.
        while (
          (this.roles.size || this.inflight.size) &&
          Date.now() < this.stopDeadline
        ) {
          this.pump();
          await sleep(10);
        }
        const remaining = Math.max(0, this.stopDeadline - Date.now());
        if (this.guardClosing) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              this.guardClosing,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, remaining);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        this.recordInterruption(instance);
      } finally {
        this.retired = true;
        if (server) {
          server.server.closeAllConnections();
          await server.close();
        }
      }
    }
  }
}

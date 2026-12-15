import type {
  Research,
  ResearchError,
  Role,
  TaskSpec,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { isResearchStopped } from "../domain/research.js";
import { isReviewActive } from "../domain/review.js";
import { researchTask } from "../task/index.js";
import { Store, type Mutation } from "../store/index.js";
import { fail, hash } from "../util.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";
import { readRoleRuntime } from "./role-runtime.js";

/** Only the current Supervisor's live role registry grants recovery authority. */
export interface LiveAgent {
  role: Role;
  worker_id?: string;
  review_id?: string;
}
type Notify = (m: Mutation, text: string, kind: "resume") => unknown;

/** Pause controls model requests; Worker budgets only control new proposals. */
export class ResearchLifecycle {
  private registeredContext?: { requestId: string; sessionId: string };

  constructor(
    private readonly store: Store,
    private readonly researchId: string,
    private readonly notify: Notify,
    private readonly liveAgents: () => readonly LiveAgent[] = () => [],
    private readonly onPause?: () => void,
  ) {}

  private requireActive(research: Research): void {
    if (isResearchStopped(research))
      fail(
        "This research has stopped and is read-only. Use /evoresearch start to fork it.",
        "research_stopped",
      );
  }

  pause(requestId?: string) {
    return this.store.mutate(
      this.researchId,
      "paused",
      (m) => {
        this.requireActive(m.research);
        if (m.research.status === "running") {
          m.research.status = "paused";
          m.research.pause_reason = "user";
          this.onPause?.();
        }
        return { status: m.research.status };
      },
      requestId,
      hash("user"),
    );
  }

  researcherFailed(m: Mutation, error: ResearchError): void {
    if (isResearchStopped(m.research)) return;
    m.research.researcher_status = "failed";
    m.research.last_error = error;
    this.pauseForResearcher(m);
  }

  researcherApiError(m: Mutation, error: ResearchError): void {
    if (isResearchStopped(m.research)) return;
    m.research.researcher_status = "api_error";
    m.research.last_error = error;
    this.pauseForResearcher(m);
  }

  private pauseForResearcher(m: Mutation): void {
    if (m.research.status === "running") {
      m.research.status = "paused";
      m.research.pause_reason = "researcher_error";
      this.onPause?.();
    }
  }

  resume(requestId?: string, task?: TaskSpec) {
    const fingerprint = task ? hash(task.raw) : undefined;
    return this.store.batch((mutate) => {
      const replay = this.store.replay<{ status: Research["status"] }>(
        this.researchId,
        "resumed",
        requestId,
        fingerprint,
      );
      if (replay) return replay;
      const research = this.store.getResearch(this.researchId);
      this.requireActive(research);
      if (research.status === "running") fail("Research is already running");
      if (
        task &&
        (task.repo !== researchTask(research).repo ||
          task.comparison_hash !== researchTask(research).comparison_hash)
      )
        fail(
          "resume task must preserve base_branch, repository, the research spec and the task text apart from limits. Change only limits; use start for a different research.",
        );
      const limitsChanged =
        task !== undefined &&
        Object.entries(research.limits).some(
          ([key, value]) =>
            task.limits[key as keyof typeof task.limits] !== value,
        );
      if (research.researcher_status === "failed") {
        const runtime = readRoleRuntime(
          this.store,
          this.researchId,
          "researcher",
        );
        if (runtime?.cleanup?.status === "unconfirmed")
          fail(
            "Previous Researcher cleanup is unconfirmed. " +
              (runtime.cleanup.error ??
                "Resolve its process cleanup error before resuming."),
            "cleanup_unconfirmed",
          );
      }
      if (
        research.researcher_status === "api_error" &&
        !this.liveAgents().some((agent) => agent.role === "researcher")
      )
        fail(
          "Researcher process is no longer available. Wait for its exit to be recorded before retrying resume.",
          "researcher_unavailable",
        );
      const restored = this.restoreApiAgents(mutate);
      return mutate(
        this.researchId,
        "resumed",
        (m) => {
          if (task) m.research.limits = task.limits;
          const restarting = m.research.researcher_status === "failed";
          if (restarting) m.research.researcher_status = "starting";
          this.finishResume(m, restored, restarting, limitsChanged);
          return { status: m.research.status };
        },
        requestId,
        fingerprint,
      );
    });
  }

  /** Restore only API-suspended roles that this owner still actually manages. */
  private restoreApiAgents(mutate: Store["mutate"]): string[] {
    const agents = this.liveAgents();
    const restored: string[] = [];
    // Restore pending reviews first so a Worker's phase observes the same round.
    for (const agent of agents) {
      if (agent.role !== "reviewer" || !agent.review_id) continue;
      const worker = agent.worker_id
        ? this.store.worker(this.researchId, agent.worker_id)
        : undefined;
      if (
        !worker ||
        TERMINAL_WORKERS.has(worker.status) ||
        worker.status === "cancelling"
      )
        continue;
      const review = this.store
        .reviews(this.researchId, worker.worker_id)
        .find((review) => review.review_id === agent.review_id);
      if (review?.status !== "api_error") continue;
      mutate(this.researchId, "review_api_resumed", (m) => {
        this.store.saveReview(m, {
          ...review,
          status: "running",
          finished_at: null,
          last_error: null,
        });
        if (
          worker.last_error?.source === "reviewer" &&
          worker.last_error.occurred_at === review.last_error?.occurred_at
        ) {
          worker.last_error = null;
          this.store.saveWorker(m, worker);
        }
      });
      restored.push(
        "Reviewer " + review.reviewer_id + " for Worker " + worker.worker_id,
      );
    }
    for (const agent of agents) {
      if (agent.role !== "worker" || !agent.worker_id) continue;
      const worker = this.store.worker(this.researchId, agent.worker_id);
      if (worker.status !== "api_error") continue;
      const reviewing = this.store
        .reviews(this.researchId, worker.worker_id)
        .some(isReviewActive);
      const evaluating = this.store
        .evaluations(this.researchId, worker.worker_id)
        .some((run) => ["starting", "running", "unknown"].includes(run.status));
      mutate(this.researchId, "worker_api_resumed", (m) => {
        this.store.saveWorker(m, {
          ...worker,
          status: reviewing
            ? "reviewing"
            : evaluating
              ? "evaluating"
              : "running",
          last_error: null,
        });
      });
      restored.push("Worker " + worker.worker_id);
    }
    if (
      this.store.getResearch(this.researchId).researcher_status ===
        "api_error" &&
      agents.some((agent) => agent.role === "researcher")
    ) {
      restored.unshift("Researcher");
    }
    return restored;
  }

  private finishResume(
    m: Mutation,
    restored: string[],
    reopened: boolean,
    limitsChanged: boolean,
  ): void {
    if (m.research.researcher_status === "api_error") {
      m.research.researcher_status = "running";
      m.research.last_error = null;
    }
    // A restarted runner adds its own continuation after the pending inbox.
    // Only changed limits and restored API roles need a persisted update here.
    if (restored.length || limitsChanged) {
      this.notify(
        m,
        [
          ...(!reopened ? ["Research has resumed."] : []),
          ...(limitsChanged
            ? [
                "Research limits have changed. Current limits:\n" +
                  JSON.stringify(m.research.limits, null, 2) +
                  "\nUsed budgets and completed results are unchanged.",
              ]
            : []),
          ...(restored.length
            ? [
                "Agents released by this resume request after model errors:\n" +
                  restored.join("\n") +
                  "\nUse current Agent records for their latest status.",
              ]
            : []),
          "Completed experiments are preserved. Workers and Reviewers that failed for other reasons have not been restarted.",
        ].join("\n\n"),
        "resume",
      );
    }
    // This transaction releases every model gate only after all role records
    // and the one necessary Researcher notification have been saved.
    m.research.status = "running";
    m.research.pause_reason = null;
  }

  /** Registration records a ready writer; resume already released the model gates. */
  researcherReady(m: Mutation, requestId?: string, sessionId?: string): void {
    if (m.research.researcher_status === "starting")
      m.research.researcher_status = "idle";
    if (requestId) {
      const key = researcherContextKey(this.researchId);
      const context = this.store.metadata<ResearcherContext>(key);
      // Only an identical retry may register after the handoff was consumed.
      const matches = context
        ? context.request_id === requestId
        : this.registeredContext?.requestId === requestId &&
          this.registeredContext.sessionId === sessionId;
      if (!sessionId || !matches)
        fail("Researcher context transition is no longer current");
      if (context) {
        this.store.deleteMetadata(key);
        this.registeredContext = { requestId, sessionId };
      }
    }
    if (m.research.last_error !== null) m.research.last_error = null;
  }
}

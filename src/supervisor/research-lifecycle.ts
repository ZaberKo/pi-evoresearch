import type { Research, ResearchError, TaskSpec } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { isResearchStopped } from "../domain/research.js";
import { researchTask } from "../task/index.js";
import { Store, type Mutation } from "../store/index.js";
import { fail, hash, id } from "../util.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";
import type { GuardCleanup } from "../resources/guard-report.js";

type Notify = (m: Mutation, text: string, kind: "pause" | "resume") => unknown;
type PauseReason = NonNullable<Research["pause_reason"]>;

/** Research dispatch and Researcher recovery share one transactional state machine.
 * Worker failures remain local; stopping the owning Supervisor is a separate lifecycle.
 */
export class ResearchLifecycle {
  constructor(
    private readonly store: Store,
    private readonly researchId: string,
    private readonly notify: Notify,
  ) {}

  private requireActive(research: Research): void {
    if (isResearchStopped(research))
      fail(
        "This research has stopped and is read-only. Use /evoresearch start to load saved progress.",
        "research_stopped",
      );
  }

  private budgetExhausted(research: Research): boolean {
    return (
      (research.limits.max_proposals !== null &&
        research.worker_launches >= research.limits.max_proposals) ||
      (research.limits.max_walltime !== null &&
        Date.now() - research.created_at >= research.limits.max_walltime * 1000)
    );
  }

  settle(m: Mutation): void {
    if (
      m.research.status === "pausing" &&
      !this.store
        .workers(this.researchId)
        .some((w) => !TERMINAL_WORKERS.has(w.status))
    )
      m.research.status = "paused";
  }

  /** Admission consumes budget in this transaction; reuse the same pause rule. */
  checkBudget(m: Mutation): void {
    if (this.budgetExhausted(m.research)) this.pauseDispatch(m, "budget");
  }

  private pauseDispatch(m: Mutation, reason: PauseReason): void {
    if (m.research.status !== "running") return;
    m.research.status = "pausing";
    m.research.pause_reason = reason;
    // A failed Researcher cannot consume its own pause notification. Recovery
    // supplies the current state instead of delivering an obsolete instruction.
    if (reason !== "researcher_failed")
      this.notify(
        m,
        `New Worker admission was paused (${reason}). Already accepted Workers continue. While research is paused, do not launch new Workers; collect and summarize their results.`,
        "pause",
      );
    this.settle(m);
  }

  pause(reason: "user" | "budget" = "user", requestId?: string) {
    return this.store.mutate(
      this.researchId,
      "paused",
      (m) => {
        this.requireActive(m.research);
        // A new user pause during rebuilding cancels the pending dispatch resume.
        // Otherwise repeated pause is a no-op, including its notification and reason.
        const key = researcherContextKey(this.researchId);
        const context = this.store.metadata<ResearcherContext>(key);
        if (reason === "user" && context?.resume_dispatch) {
          this.store.setMetadata(key, { ...context, resume_dispatch: false });
          m.research.pause_reason = "user";
        }
        this.pauseDispatch(m, reason);
        return { status: m.research.status };
      },
      requestId,
      hash(reason),
    );
  }

  /** Called in the same transaction which closes the failed role runtime. */
  researcherFailed(m: Mutation, error: ResearchError): void {
    if (isResearchStopped(m.research)) return;
    m.research.researcher_status = "failed";
    m.research.last_error = error;
    const key = researcherContextKey(this.researchId);
    const context = this.store.metadata<ResearcherContext>(key);
    if (context?.resume_dispatch)
      this.store.setMetadata(key, { ...context, resume_dispatch: false });
    this.pauseDispatch(m, "researcher_failed");
    this.settle(m);
  }

  resume(requestId?: string, task?: TaskSpec) {
    return this.store.mutate(
      this.researchId,
      "resumed",
      (m) => {
        const research = m.research;
        this.requireActive(research);
        if (
          ["refresh_pending", "starting"].includes(research.researcher_status)
        )
          fail(
            "Researcher is already rebuilding. Wait for initialization to finish before resuming.",
            "researcher_rebuilding",
          );
        if (research.status === "running") fail("Research is already running");
        if (
          task &&
          (task.repo !== researchTask(research).repo ||
            task.comparison_hash !== researchTask(research).comparison_hash)
        )
          fail(
            "resume task must preserve base_branch, repository, the research spec and the task text apart from limits. Change only limits; use start for a different research.",
          );
        const limitsChanged = task !== undefined;
        if (task) research.limits = task.limits;
        if (this.budgetExhausted(research))
          fail(
            "Research budget is exhausted. Increase or remove the exhausted max_proposals/max_walltime in research.md, then use /evoresearch resume; used totals are not reset.",
            "budget_exhausted",
          );

        if (research.researcher_status === "failed") {
          const runtime = this.store.metadata<{ cleanup?: GuardCleanup }>(
            "runtime:" + this.researchId + ":researcher",
          );
          if (runtime?.cleanup?.status === "unconfirmed")
            fail(
              "Previous Researcher cleanup is unconfirmed. " +
                (runtime.cleanup.error ??
                  "Resolve its process cleanup error before resuming."),
              "cleanup_unconfirmed",
            );
          const key = researcherContextKey(this.researchId);
          const context = this.store.metadata<ResearcherContext>(key);
          this.store.setMetadata(key, {
            request_id: requestId ?? id(),
            kind: "retry",
            source: research.researcher_session ?? context?.source ?? null,
            notice: context?.notice,
            resume_dispatch: true,
          } satisfies ResearcherContext);
          research.researcher_status = "refresh_pending";
          // Registration commits recovery. Until then dispatch remains paused,
          // with its previous error and usable context still available.
          return { status: research.status };
        }
        research.status = "running";
        research.pause_reason = null;
        this.notify(
          m,
          "Research has resumed. Continue planning experiments using the current Worker results and available capacity." +
            (limitsChanged
              ? " Research limits have changed; used budgets and baseline are unchanged."
              : ""),
          "resume",
        );
        return { status: research.status };
      },
      requestId,
      task ? hash(task.raw) : undefined,
    );
  }

  /** A new Researcher has initialized and registered under the current nonce. */
  researcherReady(m: Mutation, requestId?: string, sessionId?: string): void {
    if (m.research.researcher_status === "starting")
      m.research.researcher_status = "idle";
    if (!requestId) return;
    const key = researcherContextKey(this.researchId);
    const context = this.store.metadata<ResearcherContext>(key);
    if (!context || context.request_id !== requestId || !sessionId)
      fail("Researcher context transition is no longer current");
    if (context.applied_session_id) return;
    if (context.kind === "refresh") m.research.researcher_refresh_count++;
    this.store.setMetadata(key, {
      ...context,
      applied_session_id: sessionId,
      resume_dispatch: false,
    });
    if (context.kind !== "retry") return;
    if (m.research.last_error?.source === "researcher")
      m.research.last_error = null;
    if (!context.resume_dispatch) return;
    // Walltime can expire while summarizing. Successful recovery must not
    // authorize proposals outside the budget checked by the initial command.
    if (this.budgetExhausted(m.research)) {
      m.research.pause_reason = "budget";
      this.notify(
        m,
        "Research remains paused because its budget is exhausted. Collect and summarize existing results; do not launch new Workers.",
        "pause",
      );
      return;
    }
    m.research.status = "running";
    m.research.pause_reason = null;
    this.notify(
      m,
      "Continue the research from the supplied summary and current records. Check existing Worker results and unfinished work before proposing further experiments. Research has resumed; failed Workers have not been restarted.",
      "resume",
    );
  }

  checkDeadline(): void {
    const research = this.store.getResearch(this.researchId);
    if (research.status === "running" && this.budgetExhausted(research))
      this.pause("budget");
  }
}

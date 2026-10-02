import type { Store, Mutation } from "../store/index.js";
import { fail, id } from "../util.js";
import { supervisorRunKey, type SupervisorRun } from "./run-record.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./researcher-context.js";

/** Prepare a fresh Researcher context after the previous owner was reconciled. */
export function prepareResearchReload(
  store: Store,
  researchId: string,
  mutation?: Mutation,
): void {
  const prepare = (m: Mutation) => {
    const research = m.research;
    if (research.supervisor_pid !== null)
      fail("The previous research owner has not been reconciled.");
    const oldContext = store.metadata<ResearcherContext>(
      researcherContextKey(researchId),
    );
    const source = research.researcher_session ?? oldContext?.source ?? null;
    const run = research.supervisor_instance_id
      ? store.metadata<SupervisorRun>(
          supervisorRunKey(researchId, research.supervisor_instance_id),
        )
      : undefined;
    const workers = store
      .workers(researchId)
      .filter((w) => w.status === "interrupted")
      .map((w) => ({
        worker_id: w.worker_id,
        description: w.description,
        assignment: w.assignment.file_path,
        worktree: w.worktree_path,
        experiment: w.experiment_path,
        last_error: w.last_error,
      }));
    const evaluations = store
      .evaluations(researchId)
      .filter((e) => e.status === "unknown")
      .map((e) => ({
        worker_id: e.worker_id,
        run_number: e.run_number,
        output_directory: e.output_directory,
        error: e.error,
      }));
    const notice = [
      "The user explicitly loaded this stopped research into a new Researcher session.\nPreviously completed results and research limits remain in effect. No interrupted\nWorker, Reviewer, tool call, or experiment has been restarted automatically.",
      research.supervisor_instance_id === null
        ? `The previous research did not finish startup.\n${research.last_error?.message ?? "No Agent session was started."}`
        : `Previous runtime exit: ${run?.exit?.reason ?? "no completed shutdown record"}.\nRecorded or detected at: ${run?.exit?.recorded_at ?? "unknown"}.`,
      ...(research.supervisor_instance_id !== null &&
      (!run?.exit || run.exit.reason === "unclean_exit")
        ? [
            "The previous Supervisor process disappeared without completing shutdown. Its exact exit\ncause and time are unknown. The old conversation may describe work as running;\nthe reconciled SQLite state below supersedes those statements. Do not infer a\nsuccessful experiment from partial output or replay unfinished tool calls.",
          ]
        : []),
      `Workers requiring a decision and their recorded interruption information:\n${JSON.stringify(workers, null, 2)}`,
      `Experiment processes whose outcome remains uncertain:\n${JSON.stringify(evaluations, null, 2)}`,
    ].join("\n\n");
    store.setMetadata(researcherContextKey(researchId), {
      request_id: id(),
      kind: "reload",
      source: source?.leaf_id ? source : null,
      notice,
    } satisfies ResearcherContext);
    research.researcher_session = null;
    research.researcher_status = "starting";
    return {};
  };
  if (mutation) prepare(mutation);
  else store.mutate(researchId, "research_reload_requested", prepare);
}

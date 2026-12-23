import type { Evaluation, Review, Worker } from "../protocol/index.js";
import { fail } from "../util.js";
import { retainedRuns } from "./run-files.js";
import { implementationReview } from "./validation.js";

/** Select successful measurements of the approval applicable to the delivered HEAD. */
export async function selectResultRuns(
  worker: Worker,
  commit: string,
  evaluations: Evaluation[],
  reviews: Review[],
): Promise<{ retained: Evaluation[]; selected: Evaluation[] }> {
  if (
    evaluations.some((run) =>
      ["starting", "running", "unknown"].includes(run.status),
    )
  )
    fail(
      "Finish or stop all experiments and wait for their final status before completing this Worker.",
    );

  const approval = await implementationReview(
    worker,
    commit,
    evaluations,
    reviews,
  );
  if (approval?.decision === "changes_requested")
    fail(
      "The review of this implementation requests changes. Address the findings and obtain approval before completing it.",
    );

  const retained = (await retainedRuns(worker, commit, evaluations)).sort(
    (a, b) => a.run_number - b.run_number,
  );
  const selected = retained.filter(
    (run) =>
      approval?.decision === "approved" &&
      run.code_commit === approval.reviewed_commit &&
      run.status === "succeeded" &&
      run.metrics &&
      run.exit_code === 0 &&
      !run.error,
  );
  if (!selected.length) {
    const review =
      approval?.decision === "approved"
        ? ""
        : "Call request_review and obtain approval first. ";
    fail(
      `No successful runs with saved outputs match HEAD ${commit}. ${review}` +
        "Run background_bash({command, evaluation: true}) and wait for status succeeded before retrying complete_worker. " +
        "To submit an earlier measured version, return to its saved output commit.",
    );
  }
  return { retained, selected };
}

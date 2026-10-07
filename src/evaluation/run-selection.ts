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
    fail("Finish or resolve all executions before completing this Worker");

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
  if (!selected.length)
    fail(
      `No successful runs are available for the implementation at current HEAD ${commit} with saved outputs retained in its history. Cannot generate a valid result.json or complete this Worker as completed. Run this implementation with background_bash({command, evaluation: true}), obtaining Reviewer approval first if needed, and wait for a successful run and its outputs to be saved before retrying complete_worker. If you intend to deliver an earlier measured version, return to its saved output commit first; runs from another implementation cannot be used for the current HEAD.`,
    );
  return { retained, selected };
}

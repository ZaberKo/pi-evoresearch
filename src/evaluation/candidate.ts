import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  Worker,
  Evaluation,
  Review,
  TaskSpec,
} from "../protocol/index.js";
import { head, safePath, committedRecord } from "../git.js";
import { runDirectories } from "../worker-paths.js";
import { fail } from "../util.js";
import { readMetrics } from "./metrics.js";
import { validateReviewedRunFiles } from "./run-files.js";
import { validateWorktree } from "./worktree.js";

export type CandidatePhase = "review" | "execution" | "completion";

/** Validate the workspace against supplied records; never reads or writes the database. */
export async function validateWorkerCandidate(
  task: TaskSpec,
  w: Worker,
  runs: Evaluation[],
  reviews: Review[],
  phase: CandidatePhase,
  writableRecords: readonly string[] = [],
): Promise<{ commit: string }> {
  const commit = await head(w.worktree_path);
  if (
    reviews.some(
      (r) => !Number.isSafeInteger(r.run_boundary) || r.run_boundary < 0,
    )
  )
    fail("Invalid review run boundary in research records");
  const review = reviews.findLast(
    (r) => r.candidate_commit === commit && r.status === "completed",
  );
  const writable =
    phase === "execution" &&
    review?.status === "completed" &&
    review.decision === "approved"
      ? runDirectories(
          w,
          runs.filter((run) => run.run_number > review.run_boundary),
        )
      : [];
  // Completion owns these exact files and rewrites them from validated input.
  // A failed write/commit can leave them dirty; retries must still reject
  // every other uncommitted implementation or measurement change.
  const candidate = await validateWorktree(w, writable, writableRecords);
  if (candidate.commit !== commit)
    fail(
      "Worker HEAD changed during validation; finish concurrent Git operations before retrying.",
    );
  // Run-file integrity is independent of whether this phase needs approval.
  const boundary = reviews.findLast((r) => r.run_boundary > 0);
  if (boundary) {
    await validateReviewedRunFiles(
      w,
      boundary,
      runs,
      candidate.commit,
      phase === "execution",
    );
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
      { task },
    );
    if (!isDeepStrictEqual(actual, run.metrics))
      fail(
        "Metrics changed after execution: " +
          join(run.output_directory, "metrics.json") +
          ". Restore the original measured file; do not rewrite past measurements.",
      );
  }
  const assignment = (await committedRecord(task, w, "assignment.md")).text;
  if (
    assignment.replaceAll("\r\n", "\n") !==
    w.assignment.content.replaceAll("\r\n", "\n")
  )
    fail("Assignment differs from accepted assignment");
  return candidate;
}

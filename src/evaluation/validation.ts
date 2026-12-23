import type {
  Worker,
  Evaluation,
  Review,
  TaskSpec,
} from "../protocol/index.js";
import { head, committedRecord } from "../git.js";
import { runDirectories } from "../worker-paths.js";
import { fail } from "../util.js";
import { validateLocalRunMetrics } from "./run-measurements.js";
import { validateRunFiles } from "./run-files.js";
import { validateWorktree } from "./worktree.js";
import { validateRunOutputCommit } from "./run-archive.js";

export type ValidationPhase = "review" | "execution" | "completion";

/** Output commits extend an approved implementation without manufacturing new reviews. */
export async function implementationReview(
  worker: Worker,
  commit: string,
  runs: Evaluation[],
  reviews: Review[],
): Promise<Review | undefined> {
  const outputs = new Map(
    runs
      .filter((run) => run.output_commit)
      .map((run) => [run.output_commit!, run]),
  );
  const commits = new Set<string>();
  let current = commit;
  while (!commits.has(current)) {
    commits.add(current);
    const run = outputs.get(current);
    if (!run) break;
    // Only recorded output commits whose changes stay inside their own run
    // directory can carry approval across a new SHA.
    current = await validateRunOutputCommit(worker, run, current);
  }
  return reviews.findLast(
    (review) =>
      review.status === "completed" && commits.has(review.reviewed_commit),
  );
}

/** Validate filesystem state against supplied records; no database dependency. */
export async function validateWorkerState(
  task: TaskSpec,
  worker: Worker,
  runs: Evaluation[],
  phase: ValidationPhase,
): Promise<{ commit: string }> {
  const commit = await head(worker.worktree_path);
  const active = runs.filter(
    (run) =>
      !run.output_commit &&
      ["starting", "running", "unknown"].includes(run.status),
  );
  const writable = phase === "execution" ? runDirectories(worker, active) : [];
  const current = await validateWorktree(worker, writable);
  if (current.commit !== commit)
    fail(
      "Worker HEAD changed during validation; finish concurrent Git operations before retrying.",
    );
  const retained = await validateRunFiles(worker, commit, runs);
  await validateLocalRunMetrics(task, worker, retained);
  const assignment = (await committedRecord(task, worker, "assignment.md"))
    .text;
  if (
    assignment.replaceAll("\r\n", "\n") !==
    worker.assignment.content.replaceAll("\r\n", "\n")
  )
    fail(
      `${worker.assignment.file_path} differs from the accepted assignment. Restore the exact assignment text from your task message, then commit the file.`,
    );
  return current;
}

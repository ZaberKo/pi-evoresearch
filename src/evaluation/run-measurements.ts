import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Evaluation, TaskSpec, Worker } from "../protocol/index.js";
import { safePath } from "../git.js";
import { experimentRelativePath } from "../worker-paths.js";
import { fail } from "../util.js";
import { readMetrics } from "./metrics.js";
import { readRunFile } from "./run-archive.js";

/** Verify checked-out measurements against the recorded values. */
export async function validateLocalRunMetrics(
  task: TaskSpec,
  worker: Worker,
  retained: Evaluation[],
): Promise<void> {
  for (const run of retained) {
    if (!run.metrics) continue;
    const actual = readMetrics(
      await readFile(
        await safePath(
          worker.worktree_path,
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
          ". Restore the saved run files; do not rewrite past measurements.",
      );
  }
}

/** Verify the original saved measurements before using them in a result. */
export async function validateArchivedRunMetrics(
  task: TaskSpec,
  worker: Worker,
  runs: Evaluation[],
): Promise<void> {
  for (const e of runs) {
    const recordPath =
      experimentRelativePath(worker) + "/run-" + e.run_number + "/metrics.json";
    // Read the original record; HEAD preservation is checked by validateRunFiles.
    let committed: string;
    try {
      committed = await readRunFile(
        worker.worktree_path,
        worker,
        e,
        "metrics.json",
      );
    } catch {
      fail(
        "Cannot read saved " +
          recordPath +
          ". Restore its archived files and local LFS objects before completing.",
      );
    }
    if (!isDeepStrictEqual(readMetrics(committed, { task }), e.metrics))
      fail(
        "Committed " +
          recordPath +
          " differs from its recorded measurement. Restore the saved run files before completing.",
      );
  }
}

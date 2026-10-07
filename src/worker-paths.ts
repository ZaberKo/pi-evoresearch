import { isAbsolute, relative, sep } from "node:path";
import type { Worker, Evaluation } from "./protocol/index.js";
import { fail, inside } from "./util.js";
/** Git record paths are derived from the stored absolute paths, never stored twice. */
export function experimentRelativePath(
  worker: Pick<Worker, "worktree_path" | "experiment_path">,
): string {
  if (
    !isAbsolute(worker.worktree_path) ||
    !isAbsolute(worker.experiment_path) ||
    !inside(worker.worktree_path, worker.experiment_path)
  )
    fail(
      "Worker experiment_path must be an absolute path inside worktree_path",
    );
  const path = relative(worker.worktree_path, worker.experiment_path)
    .split(sep)
    .join("/");
  if (!path)
    fail(
      "Worker experiment_path must identify an experiment directory inside worktree_path",
    );
  return path;
}

/** The reserved record-directory namespace has one definition for tool and Git guards. */
export function isResearchRecordPath(path: string): boolean {
  return /^evo-(?:[a-z0-9]{12}|baseline-[0-9a-f]{7})\//.test(path);
}

/** Return only recorded run directories for this Worker, never arbitrary run-* names. */
export function runDirectories(worker: Worker, runs: Evaluation[]): string[] {
  return runs
    .filter((run) => run.worker_id === worker.worker_id)
    .map((run) => {
      const path = relative(worker.worktree_path, run.output_directory)
        .split(sep)
        .join("/");
      const expected =
        experimentRelativePath(worker) + "/run-" + run.run_number;
      if (
        !Number.isSafeInteger(run.run_number) ||
        run.run_number < 1 ||
        path !== expected
      )
        fail("Invalid recorded run directory: " + run.output_directory);
      return path;
    });
}

/** Exact allocated directories; callers select which runs may currently change. */
export function isRunFile(
  path: string,
  directories: readonly string[],
): boolean {
  return directories.some((directory) => path.startsWith(directory + "/"));
}

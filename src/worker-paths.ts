import { isAbsolute, join, relative, sep } from "node:path";
import type { CompletionRecord, Evaluation, Worker } from "./protocol/index.js";
import { fail, inside } from "./util.js";
export function workerBranch(workerId: string) {
  return "evo-" + workerId;
}
export function workerPaths(directory: string, workerId: string) {
  const worktree_path = join(directory, "worktrees", workerId);
  const branch = workerBranch(workerId);
  const experiment_path = join(worktree_path, branch);
  return {
    worktree_path,
    branch,
    experiment_path,
    assignment: join(experiment_path, "assignment.md"),
    report: join(experiment_path, "report.md"),
    result: join(experiment_path, "result.json"),
  };
}
export function runPaths(experiment: string, run: number) {
  const output_directory = join(experiment, "run-" + run);
  return {
    output_directory,
    log_path: join(output_directory, "execution.log"),
  };
}
/** complete_worker reports committed files relative to the Git root. */
export function completionPaths(
  worker: Pick<Worker, "branch" | "worktree_path" | "experiment_path">,
  status: CompletionRecord["status"],
) {
  const experiment = experimentRelativePath(worker);
  return {
    branch: worker.branch,
    worktree_path: worker.worktree_path,
    experiment_path: worker.experiment_path,
    report_path: experiment + "/report.md",
    result_path: status === "completed" ? experiment + "/result.json" : null,
  };
}

/** Git always uses repository-relative paths, including on Windows. */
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

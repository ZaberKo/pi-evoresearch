import { isAbsolute, relative, sep } from "node:path";
import type { Worker } from "./protocol/index.js";
import { fail, inside } from "./util.js";
/** Git evidence names are derived from the stored absolute paths, never stored twice. */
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

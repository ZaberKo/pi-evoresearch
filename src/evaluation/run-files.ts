import type { Evaluation, Worker } from "../protocol/index.js";
import { git } from "../git.js";
import { runDirectories } from "../worker-paths.js";
import { fail } from "../util.js";

export async function isAncestor(
  repo: string,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    await git(repo, ["merge-base", "--is-ancestor", from, to]);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** Branch membership follows the saved output commit, never run numbering or timestamps. */
export async function retainedRuns(
  worker: Worker,
  commit: string,
  runs: Evaluation[],
): Promise<Evaluation[]> {
  const retained: Evaluation[] = [];
  for (const run of runs)
    if (
      run.output_commit &&
      (await isAncestor(worker.worktree_path, run.output_commit, commit))
    )
      retained.push(run);
  return retained;
}

/** A clean rollback removes off-branch runs; retained outputs must match their original archive. */
export async function validateRunFiles(
  worker: Worker,
  commit: string,
  runs: Evaluation[],
): Promise<Evaluation[]> {
  const retained: Evaluation[] = [];
  for (const run of runs) {
    if (!run.output_commit) continue;
    const [directory] = runDirectories(worker, [run]);
    const path = ":(literal)" + directory!;
    if (await isAncestor(worker.worktree_path, run.output_commit, commit)) {
      retained.push(run);
      const changed = (
        await git(worker.worktree_path, [
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          run.output_commit,
          commit,
          "--",
          path,
        ])
      )
        .split("\0")
        .filter(Boolean);
      if (changed.length)
        fail(
          "Saved run files changed: " +
            changed.join(", ") +
            ". Restore the archived output or reset to the intended earlier commit.",
        );
    } else {
      const files = await git(worker.worktree_path, [
        "ls-tree",
        "-r",
        "--name-only",
        commit,
        "--",
        path,
      ]);
      if (files.trim())
        fail(
          "Run files from a discarded history are present at HEAD: " +
            directory +
            ". Reset to the intended history; archived runs remain available separately.",
        );
    }
  }
  return retained;
}

/** Check logs for runs already selected as belonging to this commit history. */
export async function validateRetainedRunLogs(
  worker: Worker,
  commit: string,
  runs: Evaluation[],
): Promise<void> {
  // Logs are framework-owned run files, including successful older versions.
  // Inspect Git object types without loading potentially huge log contents or
  // comparing checkout bytes with LFS pointers / line-ending conversions.
  const logDirectories = runDirectories(
    worker,
    runs.filter((run) => run.status === "succeeded"),
  );
  for (const directory of logDirectories) {
    const path = directory + "/execution.log";
    let type = "";
    try {
      type = await git(worker.worktree_path, [
        "cat-file",
        "-t",
        commit + ":" + path,
      ]);
    } catch {
      // The actionable error below also covers a missing committed file.
    }
    if (type.trim() !== "blob")
      fail(
        "Saved execution log is missing: " +
          path +
          ". Restore the archived files for runs retained on this branch before completing.",
      );
  }
}

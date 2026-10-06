import { lstat, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { git, safePath } from "../git.js";
import type { Evaluation, Review, Worker } from "../protocol/index.js";
import { fail } from "../util.js";
import { runDirectories } from "../worker-paths.js";

/** A review freezes saved run files independently of approval for candidate code. */
export async function validateReviewedRunFiles(
  worker: Worker,
  review: Review,
  runs: Evaluation[],
  commit: string,
  execution: boolean,
): Promise<void> {
  const directories = runDirectories(
    worker,
    runs.filter((run) => run.run_number <= review.run_boundary),
  );
  if (!directories.length) return;
  const paths = directories.map((path) => ":(literal)" + path);
  const changed = (
    await git(worker.worktree_path, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      review.candidate_commit,
      ...(execution ? [] : [commit]),
      "--",
      ...paths,
    ])
  )
    .split("\0")
    .filter(Boolean);
  const untracked = execution
    ? (
        await git(worker.worktree_path, [
          "ls-files",
          "--others",
          "-z",
          "--",
          ...paths,
        ])
      )
        .split("\0")
        .filter(Boolean)
    : [];
  if (!changed.length && !untracked.length) return;

  // Returning to an approved old commit can leave later run files untracked.
  // Compare it with the saved Git blobs without requiring another code commit.
  if (
    execution &&
    (await worktreeMatchesRunFiles(
      worker,
      review.candidate_commit,
      directories,
    ))
  )
    return;
  fail(
    "Previously saved run files changed. Restore these files; review cannot authorize rewriting past measurements:\n" +
      [...new Set([...changed, ...untracked])]
        .map((path) => "- " + JSON.stringify(path))
        .join("\n"),
  );
}

async function worktreeMatchesRunFiles(
  worker: Worker,
  commit: string,
  directories: string[],
): Promise<boolean> {
  const entries = (
    await git(worker.worktree_path, [
      "ls-tree",
      "-r",
      "-z",
      commit,
      "--",
      ...directories.map((path) => ":(literal)" + path),
    ])
  )
    .split("\0")
    .filter(Boolean);
  const expected = new Map(
    entries.map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, type, hash] = entry.slice(0, tab).split(" ");
      return [entry.slice(tab + 1), { mode, type, hash }] as const;
    }),
  );
  const checkMode =
    (
      await git(worker.worktree_path, [
        "config",
        "--bool",
        "core.filemode",
      ]).catch(() => "false")
    ).trim() === "true";
  const actual = new Set<string>();
  const walk = async (path: string): Promise<boolean> => {
    let stat;
    try {
      stat = await lstat(await safePath(worker.worktree_path, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) {
      for (const name of await readdir(resolve(worker.worktree_path, path))) {
        if (!(await walk(path + "/" + name))) return false;
      }
      return true;
    }
    if (!stat.isFile()) return false;
    actual.add(path);
    const entry = expected.get(path);
    if (!entry || entry.type !== "blob" || entry.mode === "120000")
      return false;
    if (checkMode && (entry.mode === "100755") !== !!(stat.mode & 0o111))
      return false;
    // --path applies the same Git clean filters (including LFS and CRLF) as add.
    const hash = (
      await git(worker.worktree_path, [
        "hash-object",
        "--path=" + path,
        "--",
        resolve(worker.worktree_path, path),
      ])
    ).trim();
    return hash === entry.hash;
  };
  for (const directory of directories)
    if (!(await walk(directory))) return false;
  return actual.size === expected.size;
}

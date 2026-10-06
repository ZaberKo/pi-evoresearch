import { readFile, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Worker } from "../protocol/index.js";
import { git, head, safePath, researchStateIgnored } from "../git.js";
import {
  experimentRelativePath,
  isResearchRecordPath,
  isRunFile,
} from "../worker-paths.js";
import { fail } from "../util.js";

/** Check branch, protected paths and uncommitted files against the allowed run directories. */
export async function validateWorktree(
  w: Worker,
  writableRuns: readonly string[] = [],
  writableRecords: readonly string[] = [],
): Promise<{ commit: string }> {
  const branch = (
    await git(w.worktree_path, ["symbolic-ref", "--quiet", "HEAD"]).catch(
      (error: { code?: string | number }) => {
        // Git exits 1 for detached HEAD; other failures still need diagnosis.
        if (error.code === 1) return "";
        throw error;
      },
    )
  ).trim();
  if (branch !== "refs/heads/" + w.branch)
    fail(
      "Worker must stay on branch " +
        w.branch +
        ". Preserve any new commits, switch back to this Worker's branch with the intended implementation, then retry.",
    );
  const commit = await head(w.worktree_path);
  let gitignore = "";
  try {
    const path = join(w.worktree_path, ".gitignore");
    if (!(await lstat(path)).isFile())
      fail(".gitignore must be a regular file, not a symbolic link.");
    gitignore = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!researchStateIgnored(gitignore))
    fail(
      ".gitignore must ignore /.evoresearch/. Research state is not candidate code.",
    );
  try {
    await git(w.worktree_path, [
      "merge-base",
      "--is-ancestor",
      w.parent_commit,
      commit,
    ]);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1)
      fail("Candidate must descend from its fixed parent commit");
    throw error;
  }
  // Parents were validated under this frozen task; check only this child's changes.
  const changed = new Set(
    (
      await git(w.worktree_path, [
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        w.parent_commit,
        commit,
        "--",
      ])
    )
      .split("\0")
      .filter(Boolean),
  );
  const records = experimentRelativePath(w) + "/";
  for (const p of changed) {
    if (p.startsWith(".evoresearch/")) fail("Research state cannot be edited");
    if (isResearchRecordPath(p) && !p.startsWith(records))
      fail("Ancestor records are immutable: " + p);
    try {
      await safePath(w.worktree_path, p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const tree = (await git(w.worktree_path, ["ls-tree", "-r", "-z", commit]))
    .split("\0")
    .filter(Boolean);
  for (const entry of tree) {
    const filename = entry.slice(entry.indexOf("\t") + 1);
    if (filename.startsWith(records) && entry.startsWith("120000 "))
      fail(
        "Worker record files must not be symlinks: " +
          filename +
          ". Save the actual artifact inside its run directory and commit its contents (use Git LFS for large files).",
      );
    if (entry.startsWith("160000 ") && changed.has(filename))
      fail(
        "Changed submodules require an explicit supported evaluation adapter: " +
          filename,
      );
  }
  const dirty = (
    await git(w.worktree_path, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      "HEAD",
      "--",
    ])
  )
    .split("\0")
    .filter(Boolean);
  // Ignored files are declared non-candidate content by the project's .gitignore.
  const untracked = (
    await git(w.worktree_path, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ])
  )
    .split("\0")
    .filter(Boolean);
  // Worker records must be saved even if a project ignore rule accidentally matches them.
  const untrackedRecords = (
    await git(w.worktree_path, ["ls-files", "--others", "-z", "--", records])
  )
    .split("\0")
    .filter(Boolean);
  const pending = [...new Set([...dirty, ...untracked, ...untrackedRecords])];
  const forbidden = pending.filter(
    (path) => !isRunFile(path, writableRuns) && !writableRecords.includes(path),
  );
  for (const p of pending) {
    if (p.startsWith(records)) {
      try {
        if ((await lstat(resolve(w.worktree_path, p))).isSymbolicLink())
          fail(
            "Worker record files must not be symlinks: " +
              p +
              ". Save the actual artifact inside its run directory and commit its contents (use Git LFS for large files).",
          );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (p.startsWith(".evoresearch/")) fail("Research state cannot be edited");
    if (isResearchRecordPath(p) && !p.startsWith(records))
      fail("Ancestor records are immutable: " + p);

    try {
      await safePath(w.worktree_path, p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  if (forbidden.length)
    fail(
      "Commit implementation and existing run output files before review/completion; during an experiment only allocated runs after the review boundary may change. Unexpected uncommitted files:\n" +
        forbidden.map((path) => "- " + JSON.stringify(path)).join("\n") +
        "\nRestore protected records. Commit intended changes before retrying; any new commit requires request_review() approval before another formal experiment.",
    );
  // Git deliberately hides these paths from ordinary status/diff checks. Reject
  // the flags rather than implement another filesystem/content hashing scheme.
  const hidden = (await git(w.worktree_path, ["ls-files", "-v", "-z"]))
    .split("\0")
    .filter((line) => /^[a-zS] /.test(line));
  if (hidden.length)
    fail(
      "Clear assume-unchanged/skip-worktree flags before review or execution: " +
        hidden.map((line) => line.slice(2)).join(", "),
    );
  return { commit };
}

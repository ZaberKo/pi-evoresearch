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

function readOnlyRecord(path: string, parentCommit: string) {
  return `Baseline and ancestor records are read-only: ${path}. Preserve any content you need elsewhere, then make this path match parent commit ${parentCommit}.`;
}

/** Only uncommitted changes detected on the launch revision permit cleanup advice. */
export class PendingRunChanges extends Error {
  constructor(
    message: string,
    readonly commit: string,
  ) {
    super(message);
  }
}

export async function workerBranchHead(w: Worker): Promise<string> {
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
  return head(w.worktree_path);
}

export async function checkIndexFlags(w: Worker): Promise<void> {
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
}

/** Check branch, protected paths and uncommitted files against the allowed run directories. */
export async function validateWorktree(
  w: Worker,
  writableRuns: readonly string[] = [],
): Promise<{ commit: string }> {
  const commit = await workerBranchHead(w);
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
      ".gitignore must ignore /.evoresearch/. Research state is not implementation code.",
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
      fail(
        `Worker HEAD ${commit} must descend from its parent commit ${w.parent_commit}. Preserve your current work, then reapply your changes on top of the parent commit.`,
      );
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
    if (p.startsWith(".evoresearch/"))
      fail("Research state cannot be edited: " + p);
    if (isResearchRecordPath(p) && !p.startsWith(records))
      fail(readOnlyRecord(p, w.parent_commit));
    try {
      await safePath(w.worktree_path, p);
    } catch (e) {
      // A deleted child of a directory replaced by a file is also absent.
      if (
        !["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")
      )
        throw e;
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
          ". Run outputs must be regular files. Use Git LFS for large files.",
      );
    if (entry.startsWith("160000 ") && changed.has(filename))
      fail(
        `Submodule changes are not supported: ${filename}. Preserve any work you need, then make this path match parent commit ${w.parent_commit}.`,
      );
  }
  await checkIndexFlags(w);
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
  // A staged edit can be hidden by restoring only the worktree copy to HEAD.
  // Review/execution require both the index and the worktree to be clean.
  const staged = (
    await git(w.worktree_path, [
      "diff",
      "--cached",
      "--no-renames",
      "--name-only",
      "-z",
      "HEAD",
      "--",
    ])
  )
    .split("\0")
    .filter(Boolean);
  // Ignored files are declared generated content by the project's .gitignore.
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
  const pending = [
    ...new Set([...dirty, ...staged, ...untracked, ...untrackedRecords]),
  ];
  const forbidden = pending.filter((path) => !isRunFile(path, writableRuns));
  for (const p of pending) {
    if (p.startsWith(records)) {
      try {
        if ((await lstat(resolve(w.worktree_path, p))).isSymbolicLink()) {
          const message = `Worker record files must not be symlinks: ${p}. Write regular files when retrying. Never follow the link to clean up its target.`;
          if (isRunFile(p, writableRuns))
            throw new PendingRunChanges(message, commit);
          fail(message);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (p.startsWith(".evoresearch/"))
      fail("Research state cannot be edited: " + p);
    if (isResearchRecordPath(p) && !p.startsWith(records))
      fail(readOnlyRecord(p, w.parent_commit));

    try {
      await safePath(w.worktree_path, p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  if (forbidden.length) {
    const paths = forbidden
      .map((path) => "- " + JSON.stringify(path))
      .join("\n");
    if (writableRuns.length)
      throw new PendingRunChanges(
        "Unexpected changes outside the allocated run directory:\n" + paths,
        commit,
      );
    fail(
      "Keep the worktree clean. Restore saved run files and commit intended implementation changes before retrying. After a manual commit, call request_review() before the next formal experiment.\nUnexpected uncommitted files:\n" +
        paths,
    );
  }
  return { commit };
}

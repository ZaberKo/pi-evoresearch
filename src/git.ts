import {
  experimentRelativePath,
  isResearchRecordPath,
} from "./worker-paths.js";
import { executeCommand } from "./resources/commands.js";
import {
  readFile,
  realpath,
  lstat,
  readlink,
  mkdir,
  access,
} from "node:fs/promises";
import ignore from "ignore";
import { dirname, join, resolve, relative, sep } from "node:path";
import type { Worker, TaskSpec } from "./protocol/index.js";
import { inside, fail } from "./util.js";
export async function git(cwd: string, args: string[]): Promise<string> {
  return (
    await executeCommand("git", args, {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
    })
  ).stdout;
}
/** Path-producing Git commands append one LF; other whitespace belongs to the path. */
export async function gitOutputPath(
  cwd: string,
  args: string[],
): Promise<string> {
  const output = await git(cwd, args);
  if (!output.endsWith("\n")) fail("Git did not return a terminated path");
  return output.slice(0, -1);
}
/** Check only the supplied root .gitignore, independently of local Git settings. */
export function researchStateIgnored(gitignore: string): boolean {
  return ignore({ ignorecase: false }).add(gitignore).ignores(".evoresearch/");
}
export async function createWorktree(
  task: TaskSpec,
  worker: Worker,
): Promise<void> {
  await mkdir(dirname(worker.worktree_path), { recursive: true });
  try {
    await access(worker.worktree_path);
    const actual = await gitOutputPath(worker.worktree_path, [
      "rev-parse",
      "--show-toplevel",
    ]);
    const branch = (
      await git(worker.worktree_path, ["symbolic-ref", "--short", "HEAD"])
    ).trim();
    if (
      (await realpath(actual)) !== (await realpath(worker.worktree_path)) ||
      branch !== worker.branch
    )
      fail("Existing worktree belongs to another worker");
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  await git(task.repo, [
    "worktree",
    "add",
    "-b",
    worker.branch,
    worker.worktree_path,
    worker.parent_commit,
  ]);
}
export async function safePath(
  root: string,
  path: string,
  mustExist = true,
): Promise<string> {
  const target = resolve(root, path);
  if (!inside(root, target)) fail("Path escapes workspace");
  const rootReal = await realpath(root);
  let current = rootReal;
  for (const part of relative(resolve(root), target)
    .split(sep)
    .filter(Boolean)) {
    const next = join(current, part);
    let stat;
    try {
      stat = await lstat(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      if (mustExist) throw e;
      return target;
    }
    if (stat.isSymbolicLink()) {
      const destination = resolve(dirname(next), await readlink(next));
      if (!inside(rootReal, destination)) fail("Symlink escapes workspace");
      try {
        current = await realpath(next);
      } catch {
        fail("Cannot verify dangling or cyclic symlink inside workspace");
      }
      if (!inside(rootReal, current)) fail("Symlink escapes workspace");
    } else current = next;
  }
  if (mustExist) await lstat(target);
  return target;
}
export async function readAt(
  repo: string,
  commit: string,
  path: string,
): Promise<string> {
  if (
    !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(commit) ||
    path.startsWith("/") ||
    path.split("/").includes("..")
  )
    fail("Invalid Git evidence reference");
  return git(repo, ["show", commit + ":" + path]);
}
export async function head(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}
/** Exact allocated directories; callers select the review boundary and phase. */
export function isRunEvidence(
  path: string,
  directories: readonly string[],
): boolean {
  return directories.some((directory) => path.startsWith(directory + "/"));
}

/** Inspect every intervening commit: an edit followed by a revert is still an edit. */
export async function onlyEvidenceChanges(
  w: Worker,
  from: string,
  to: string,
  runDirectories: readonly string[],
): Promise<boolean> {
  try {
    await git(w.worktree_path, ["merge-base", "--is-ancestor", from, to]);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
  const range = from + ".." + to;
  // A merge can conceal changes along a side branch; finalization is linear.
  if (
    (await git(w.worktree_path, ["rev-list", "--min-parents=2", range])).trim()
  )
    return false;
  // Empty pretty format plus -z emits only NUL-terminated paths from each
  // commit. Unlike an endpoint diff, this retains edits followed by reverts.
  // One history walk avoids launching a diff process for every evidence commit.
  const changed = (
    await git(w.worktree_path, [
      "log",
      "--format=",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-show-signature",
      "--no-color",
      "--ignore-submodules=none",
      "-z",
      range,
      "--",
    ])
  )
    .split("\0")
    .filter(Boolean);
  const records = experimentRelativePath(w);
  return changed.every(
    (path) =>
      path === records + "/result.json" ||
      path === records + "/report.md" ||
      isRunEvidence(path, runDirectories),
  );
}

export async function validateCandidate(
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
        "Worker evidence must not be a symlink: " +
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
  // Evidence must be saved even if a project ignore rule accidentally matches it.
  const untrackedEvidence = (
    await git(w.worktree_path, ["ls-files", "--others", "-z", "--", records])
  )
    .split("\0")
    .filter(Boolean);
  const pending = [...new Set([...dirty, ...untracked, ...untrackedEvidence])];
  const forbidden = pending.filter(
    (path) =>
      !isRunEvidence(path, writableRuns) && !writableRecords.includes(path),
  );
  for (const p of pending) {
    if (p.startsWith(records)) {
      try {
        if ((await lstat(resolve(w.worktree_path, p))).isSymbolicLink())
          fail(
            "Worker evidence must not be a symlink: " +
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
      "Commit implementation and existing evidence before review/completion; during an experiment only allocated runs after the review boundary may change. Unexpected uncommitted files:\n" +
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
export async function committedRecord(
  task: TaskSpec,
  w: Worker,
  filename: "assignment.md" | "report.md" | "result.json",
): Promise<{ commit: string; text: string }> {
  const path = experimentRelativePath(w) + "/" + filename;
  const commit = await head(w.worktree_path);
  let text: string;
  try {
    await safePath(w.worktree_path, path);
    text = await readAt(task.repo, commit, path);
  } catch (error) {
    fail(
      "Cannot read committed " +
        path +
        ". Create it in this Worker's worktree, add and commit it, then retry the requested operation. Details: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  // Compare Git content after checkout/clean conversions (for example CRLF).
  // hash-object reads the actual file even when the index says assume-unchanged.
  const [actual, committed] = await Promise.all([
    git(w.worktree_path, [
      "hash-object",
      "--path=" + path,
      "--",
      resolve(w.worktree_path, path),
    ]),
    git(task.repo, ["rev-parse", commit + ":" + path]),
  ]);
  if (actual.trim() !== committed.trim())
    fail(
      "Commit " +
        path +
        " before continuing: its current contents differ from HEAD. Add and commit the repaired file, then retry the requested operation.",
    );
  return { commit, text };
}

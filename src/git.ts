import { experimentRelativePath } from "./worker-paths.js";
import { executionErrorText } from "./error-text.js";
import { executeCommand } from "./resources/commands.js";
import { realpath, lstat, readlink, mkdir, access, rm } from "node:fs/promises";
import ignore from "ignore";
import { dirname, join, resolve, relative, sep } from "node:path";
import type { Worker, TaskSpec } from "./protocol/index.js";
import { errorMessage, inside, fail } from "./util.js";
import { lfsOid, localLfsTail } from "./git-lfs.js";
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
/** Resolve the project independently of its research task files. */
export async function repositoryRoot(cwd: string): Promise<string> {
  try {
    return await realpath(
      await gitOutputPath(cwd, ["rev-parse", "--show-toplevel"]),
    );
  } catch (error) {
    throw new Error(
      `Cannot determine the Git repository root from ${resolve(cwd)}. Check that the current directory is inside an accessible Git working tree and Git is available. Details: ${errorMessage(error)}`,
      { cause: error },
    );
  }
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
  if (!inside(root, target))
    fail(`Path escapes workspace: ${target}. Use a path inside ${root}.`);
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
      if (!inside(rootReal, destination))
        fail(
          `Symlink escapes workspace: ${next} points to ${destination}, outside ${root}.`,
        );
      try {
        current = await realpath(next);
      } catch {
        fail(
          "Cannot verify dangling or cyclic symlink inside workspace: " + next,
        );
      }
      if (!inside(rootReal, current))
        fail(
          `Symlink escapes workspace: ${next} points to ${current}, outside ${root}.`,
        );
    } else current = next;
  }
  if (mustExist) await lstat(target);
  return target;
}
/** Remove only the worktree/branch allocated to an undelivered Worker launch. */
export async function removeWorkerWorktree(
  task: TaskSpec,
  worker: Worker,
): Promise<void> {
  const path = resolve(worker.worktree_path);
  let canonical = path;
  try {
    canonical = await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const registered = (
    await git(task.repo, ["worktree", "list", "--porcelain", "-z"])
  )
    .split("\0")
    .some(
      (field) =>
        field.startsWith("worktree ") &&
        [path, canonical].includes(resolve(field.slice(9))),
    );
  if (registered)
    await git(task.repo, [
      "worktree",
      "remove",
      "--force",
      worker.worktree_path,
    ]);
  else await rm(worker.worktree_path, { recursive: true, force: true });
  const ref = "refs/heads/" + worker.branch;
  if (
    (
      await git(task.repo, ["for-each-ref", "--format=%(refname)", ref])
    ).trim() === ref
  )
    await git(task.repo, ["branch", "-D", "--", worker.branch]);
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
    fail("Invalid Git file reference");
  return git(repo, ["show", commit + ":" + path]);
}

/** Read committed text, resolving Git LFS from local storage without fetching. */
export async function readCommittedText(
  repo: string,
  commit: string,
  path: string,
): Promise<string> {
  const text = await readAt(repo, commit, path);
  const oid = lfsOid(text);
  if (!oid) return text;
  const content = await localLfsTail(repo, oid, 32 * 1024 * 1024);
  if (content.size > content.tail.length)
    fail("Committed file is too large to read as structured text");
  return content.tail.toString("utf8");
}
export async function head(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}
/** Inspect every intervening commit: an edit followed by a revert is still an edit. */
export async function onlyCompletionChanges(
  w: Worker,
  from: string,
  to: string,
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
  // One history walk avoids launching a diff process for every completion record commit.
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
      path === records + "/result.json" || path === records + "/report.md",
  );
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
    text = await readCommittedText(task.repo, commit, path);
  } catch (error) {
    fail(
      "Cannot read committed " +
        path +
        ". Check that the file exists in this Worker's worktree and is committed at HEAD.\n" +
        executionErrorText(error),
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

/** Supply only missing identity fields for framework-generated commits. */
export async function commitIdentity(worktree: string): Promise<string[]> {
  const defaults = {
    "user.name": "pi-evoresearch",
    "user.email": "pi-evoresearch@localhost",
  };
  const options: string[] = [];
  for (const [key, value] of Object.entries(defaults)) {
    let configured: string;
    try {
      configured = await git(worktree, ["config", "--get", key]);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 1) throw error;
      configured = "";
    }
    if (!configured.trim()) options.push("-c", key + "=" + value);
  }
  return options;
}

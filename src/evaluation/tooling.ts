import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { git as runGit, readAt, researchStateIgnored } from "../git.js";
import { fail } from "../util.js";

const exec = promisify(execFile);

/** Tools the runtime and every Worker depend on, as reported by `check`. */
export interface Tooling {
  git: string;
  git_lfs: string;
}

async function output(command: string, args: string[]): Promise<string | null> {
  try {
    return (await exec(command, args, { encoding: "utf8" })).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Preparation must leave the repository usable from a fresh worktree: Git drives
 * every Worker, and experiment artifacts are committed through Git LFS.
 */
export async function checkTooling(
  repo: string,
  commit: string,
): Promise<Tooling> {
  const git = await output("git", ["--version"]);
  if (!git)
    fail(
      "Git is not installed or not on PATH. pi-evoresearch drives every Worker through Git worktrees.",
    );
  const lfs = await output("git", ["-C", repo, "lfs", "version"]);
  if (!lfs)
    fail(
      "Git LFS is not installed (`git lfs version` failed). Install it from https://git-lfs.com and run `git lfs install`; experiment artifacts such as checkpoints are committed through LFS.",
    );
  if (
    !(await output("git", ["-C", repo, "config", "--get", "filter.lfs.clean"]))
  )
    fail(
      "Git LFS is installed but its filters are not configured for " +
        repo +
        ". Run `git lfs install` (or `git lfs install --local` inside the repository) so that tracked artifacts are stored through LFS in every worktree.",
    );
  await validateLfsIntegrity(repo, commit);
  let gitignore = "";
  try {
    const entry = await runGit(repo, ["ls-tree", commit, "--", ".gitignore"]);
    const mode = entry.split(" ")[0];
    if (mode === "100644" || mode === "100755")
      gitignore = await readAt(repo, commit, ".gitignore");
  } catch {
    // No .gitignore at the prepared commit; reported below.
  }
  if (!researchStateIgnored(gitignore))
    fail(
      "Committed .gitignore at " +
        commit.slice(0, 7) +
        " does not ignore /.evoresearch/. Add that pattern so research state stays out of Git, and commit .gitignore with the baseline.",
    );
  return { git, git_lfs: lfs };
}

/** Validate committed pointers and their actual local contents through Git LFS. */
export async function validateLfsIntegrity(
  repo: string,
  commit: string,
): Promise<void> {
  try {
    // Every referenced local object is required, even if fetch filters exclude it.
    await runGit(repo, [
      "-c",
      "lfs.fetchexclude=",
      "lfs",
      "fsck",
      "--pointers",
      "--objects",
      commit,
    ]);
  } catch (error) {
    fail(
      "Git LFS integrity validation failed at " +
        commit.slice(0, 7) +
        ". Committed LFS pointers must be valid and their contents must exist intact in local LFS storage. Restore missing or damaged objects from the original files; correct any attribute/pointer errors and commit the repaired files. Details: " +
        String(error),
    );
  }
}

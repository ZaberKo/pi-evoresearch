import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readAt } from "../git.js";
import { fail } from "../util.js";

const exec = promisify(execFile);

/** Tools the runtime and every Worker depend on, as reported by `check`. */
export interface Tooling {
  git: string;
  git_lfs: string;
  /** Path patterns stored through Git LFS at the prepared commit. */
  lfs_patterns: string[];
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
  let attributes = "";
  try {
    attributes = await readAt(repo, commit, ".gitattributes");
  } catch {
    // No .gitattributes at the prepared commit; reported below.
  }
  const patterns = attributes
    .split("\n")
    .filter((line) => /(^|\s)filter=lfs(\s|$)/.test(line))
    .map((line) => line.trim().split(/\s+/)[0]!)
    .filter(Boolean);
  if (!patterns.length)
    fail(
      "No Git LFS patterns are committed in .gitattributes at " +
        commit.slice(0, 7) +
        ". Declare the large experiment artifacts (checkpoints, samples, traces) with `git lfs track '<pattern>'` and commit .gitattributes with the baseline.",
    );
  return { git, git_lfs: lfs, lfs_patterns: patterns };
}

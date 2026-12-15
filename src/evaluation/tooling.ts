import { executionErrorText } from "../error-text.js";
import { executeCommand } from "../resources/commands.js";
import {
  git as runGit,
  readCommittedText,
  researchStateIgnored,
} from "../git.js";
import { errorMessage, fail } from "../util.js";

/** Tools the runtime and every Worker depend on, as reported by `check`. */
export interface Tooling {
  git: string;
  git_lfs: string;
}

async function output(command: string, args: string[]): Promise<string> {
  return (await executeCommand(command, args)).stdout.trim();
}

/**
 * Preparation must leave the repository usable from a fresh worktree: Git drives
 * every Worker, and experiment artifacts are committed through Git LFS.
 */
export async function checkTooling(
  repo: string,
  commit: string,
): Promise<Tooling> {
  const git = await output("git", ["--version"]).catch((error) =>
    fail(
      `Cannot run git --version. Check that Git is installed, executable and on Pi's PATH. Details: ${errorMessage(error)}`,
    ),
  );
  if (!git)
    fail(
      "git --version returned no version information. Check the Git executable on Pi's PATH.",
    );
  const lfs = await output("git", ["-C", repo, "lfs", "version"]).catch(
    (error) =>
      fail(
        `Cannot run git lfs version in ${repo}. Check that Git LFS is installed and usable by Pi; installation instructions: https://git-lfs.com. Details: ${errorMessage(error)}`,
      ),
  );
  if (!lfs)
    fail(
      "git lfs version returned no version information. Check the Git LFS installation used by Pi.",
    );
  let filter = "";
  try {
    filter = await output("git", [
      "-C",
      repo,
      "config",
      "--get",
      "filter.lfs.clean",
    ]);
  } catch (error) {
    // git config --get exits with 1 when the requested setting is absent.
    if ((error as { code?: unknown }).code !== 1)
      fail(
        `Cannot read the Git LFS filter configuration in ${repo}. Details: ${errorMessage(error)}`,
      );
  }
  if (!filter)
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
      gitignore = await readCommittedText(repo, commit, ".gitignore");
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
        ". Committed LFS pointers must be valid and their contents must exist intact in local LFS storage. Restore missing or damaged objects from the original files; correct any attribute/pointer errors and commit the repaired files. Details:\n" +
        executionErrorText(error),
    );
  }
}

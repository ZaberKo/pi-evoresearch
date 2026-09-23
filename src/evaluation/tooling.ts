import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { git as runGit, readAt, researchStateIgnored } from "../git.js";
import { fail } from "../util.js";

const exec = promisify(execFile);

/** Tools the runtime and every Worker depend on, as reported by `check`. */
export interface Tooling {
  git: string;
  git_lfs: string;
  /** Direct LFS patterns at the prepared commit, retaining Git's C-style quoting. */
  lfs_patterns: string[];
}

/** Read direct declarations, not glob matches or macro expansion. Preserve the
 * original spelling so quoted whitespace and octal-escaped paths stay intact.
 * Git permits attributes immediately after a closing pattern quote.
 */
function lfsPatterns(attributes: string): string[] {
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    '"': '"',
    "\\": "\\",
  };
  return attributes
    .replace(/^\uFEFF/, "")
    .split("\n")
    .flatMap((source) => {
      const line = source.trim();
      if (!line || line.startsWith("#")) return [];
      const pattern = line.match(
        /^"(?:[^"\\]|\\(?:["\\abfnrtv]|[0-3][0-7]{2}))*"|^[^\s"]\S*/,
      )?.[0];
      if (!pattern) return [];
      const decoded = pattern.startsWith('"')
        ? pattern
            .slice(1, -1)
            .replace(/\\([0-3][0-7]{2}|.)/g, (_, escape: string) =>
              escape.length === 3
                ? String.fromCharCode(Number.parseInt(escape, 8))
                : escapes[escape]!,
            )
        : pattern;
      if (!decoded || decoded.startsWith("!") || decoded.startsWith("[attr]"))
        return [];
      const attrs = line.slice(pattern.length).trim().split(/\s+/);
      // Git ignores a whole line containing an invalid attribute name; an inline
      // '# comment' is therefore not a comment and cannot prove an LFS rule.
      if (
        attrs.some(
          (attr) => !/^[-!]?[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:=.*)?$/.test(attr),
        )
      )
        return [];
      return attrs.findLast((attr) => /^[-!]?filter(?:=|$)/.test(attr)) ===
        "filter=lfs"
        ? [pattern]
        : [];
    });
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
  const patterns = lfsPatterns(attributes);
  if (!patterns.length)
    fail(
      "No Git LFS patterns are committed in .gitattributes at " +
        commit.slice(0, 7) +
        ". Declare the large experiment artifacts (checkpoints, samples, traces) with `git lfs track '<pattern>'` and commit .gitattributes with the baseline.",
    );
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
  return { git, git_lfs: lfs, lfs_patterns: patterns };
}

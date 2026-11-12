import { readdir, lstat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import type { Baseline, TaskSpec } from "../protocol/index.js";
import { git, head, readCommittedText, safePath } from "../git.js";
import { errorMessage, fail, hash } from "../util.js";
import { readMetrics } from "./metrics.js";
import { validateBaselineResult, parseResult } from "./result.js";

async function cleanBaselineBranch(task: TaskSpec): Promise<string> {
  const branch = (await git(task.repo, ["branch", "--show-current"])).trim();
  if (branch !== task.base_branch)
    fail(
      `Expected current branch ${task.base_branch} in ${task.repo}; found ${branch || "detached HEAD"}. Check YAML base_branch and switch to the prepared branch before starting research.`,
    );
  const status = (
    await git(task.repo, ["status", "--porcelain=v1", "--untracked-files=all"])
  ).trim();
  if (status)
    fail(
      `Working tree is not clean in ${task.repo}. Commit the prepared code, task files, configuration and all outputs under ${task.base_branch}/. Commit or stash unrelated changes separately, then rerun check/start from a clean working tree:\n` +
        status,
    );
  if (dirname(task.path) !== task.repo)
    fail(
      `Research task must be located at the Git repository root.
Task file: ${task.path}
Task directory: ${dirname(task.path)}
Git repository root: ${task.repo}
Move the task file to this repository root.`,
    );
  const commit = await head(task.repo);
  for (const source of [task, task.spec]) {
    let committed: string;
    try {
      committed = await readCommittedText(
        task.repo,
        commit,
        basename(source.path),
      );
    } catch (error) {
      fail(
        `Cannot read committed task source: ${source.path} at HEAD ${commit}. Confirm it is committed and any Git LFS contents are available locally. Details: ${errorMessage(error)}`,
      );
    }
    if (
      hash(committed.replaceAll("\r\n", "\n")) !==
      hash(source.raw.replaceAll("\r\n", "\n"))
    )
      fail(
        `Task source differs from the committed file at HEAD ${commit}: ${source.path}. It may have changed during this check. Save and commit the intended contents, then rerun check/start to reload the task files.`,
      );
  }
  // Git status ignores ignored files and assume-unchanged index flags. Check source
  // flags explicitly; ignored baseline evidence is checked separately below.
  const flags = (await git(task.repo, ["ls-files", "-v", "-z"]))
    .split("\0")
    .filter((x) => /^[a-zS] /.test(x));
  if (flags.length)
    fail(
      "Clear assume-unchanged/skip-worktree flags before baseline validation: " +
        flags.map((x) => x.slice(2)).join(", "),
    );
  return commit;
}

/** Recheck checkout identity after asynchronous preflight. */
export async function assertBaselineUnchanged(
  task: TaskSpec,
  commit: string,
): Promise<void> {
  if ((await cleanBaselineBranch(task)) !== commit)
    fail(
      "Baseline HEAD changed during preflight. Run check/start again from the final prepared commit.",
    );
}

export async function checkBaseline(task: TaskSpec): Promise<Baseline> {
  const commit = await cleanBaselineBranch(task);
  const directory = task.base_branch;
  const root = await safePath(task.repo, directory).catch((error) =>
    fail(
      `Cannot access baseline directory: ${join(task.repo, directory)}. Confirm it exists inside the repository and is readable. Details: ${errorMessage(error)}`,
    ),
  );
  // Every baseline file must be tracked, even if ignored by the project.
  const tracked = new Set(
    (
      await git(task.repo, [
        "ls-tree",
        "-r",
        "--name-only",
        "-z",
        commit,
        "--",
        directory,
      ])
    ).split("\0"),
  );
  async function inspect(path: string): Promise<void> {
    for (const entry of await readdir(path)) {
      const file = join(path, entry),
        stat = await lstat(file);
      const rel = relative(task.repo, file).split(sep).join("/");
      if (stat.isSymbolicLink())
        fail("Baseline files must not be symlinks: " + rel);
      if (stat.isDirectory()) await inspect(file);
      else if (!stat.isFile())
        fail("Unsupported baseline entry; expected a regular file: " + rel);
      else if (!tracked.has(rel))
        fail(
          "Baseline file is not committed: " +
            rel +
            `. Commit the prepared code, task files, configuration and all outputs under ${directory}/, then rerun check/start. If .gitignore excludes experiment outputs, add exceptions before staging them.`,
        );
    }
  }
  await inspect(root);
  const read = async (name: string) => {
    try {
      await safePath(task.repo, join(directory, name));
      return await readCommittedText(task.repo, commit, directory + "/" + name);
    } catch (error) {
      fail(
        `Cannot read committed baseline file: ${join(task.repo, directory, name)} at HEAD ${commit}. Confirm it exists, is committed and its Git LFS contents are available locally. Details: ${errorMessage(error)}`,
      );
    }
  };
  const data = parseResult(await read("result.json"), task);
  if (
    !data.selected_runs.length ||
    data.selected_runs.some((n, i, ns) => i > 0 && n <= ns[i - 1]!)
  )
    fail(
      directory +
        "/result.json selected_runs must be a nonempty ascending list without duplicates.",
    );
  const runs = await Promise.all(
    data.selected_runs.map(async (number) => {
      const file = "run-" + number + "/metrics.json";
      const raw = await read(file);
      try {
        return { number, metrics: readMetrics(raw, { task }) };
      } catch (error) {
        fail(
          `Invalid baseline measurement ${join(root, file)}: ${errorMessage(error)}`,
        );
      }
    }),
  );
  const result = validateBaselineResult(data, task, runs);
  await assertBaselineUnchanged(task, commit);
  // No synthetic execution status: preparation selects successful runs. File
  // validation can recompute selected measurements, not prove exit codes.
  return {
    commit,
    directory: join(task.repo, directory),
    result: {
      primary: result.primary,
      auxiliary: result.auxiliary,
      selected_runs: result.selected_runs,
    },
  };
}

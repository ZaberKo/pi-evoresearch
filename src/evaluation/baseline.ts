import { readdir, lstat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import type { Baseline, TaskSpec } from "../protocol/index.js";
import { git, head, readAt, safePath } from "../git.js";
import { fail, hash } from "../util.js";
import { readMetrics } from "./metrics.js";
import { aggregateResult, parseResult } from "./result.js";

async function cleanBaselineBranch(task: TaskSpec): Promise<string> {
  const branch = (await git(task.repo, ["branch", "--show-current"])).trim();
  if (branch !== task.base_branch)
    fail(
      `Expected current branch ${task.base_branch}; found ${branch || "detached HEAD"}. Switch to the prepared branch before start.`,
    );
  const status = (
    await git(task.repo, ["status", "--porcelain=v1", "--untracked-files=all"])
  ).trim();
  if (status)
    fail(
      "Working tree is not clean. Commit the preparation and baseline files before start; leave unrelated work out of that commit:\n" +
        status,
    );
  if (dirname(task.path) !== task.repo)
    fail(
      "The task must be a committed Markdown file at the repository root: " +
        task.path,
    );
  const commit = await head(task.repo);
  for (const source of [task, task.spec]) {
    let committed: string;
    try {
      committed = await readAt(task.repo, commit, basename(source.path));
    } catch {
      fail(
        "Task source is not committed: " +
          source.path +
          ". Add and commit it before starting.",
      );
    }
    if (
      hash(committed.replaceAll("\r\n", "\n")) !==
      hash(source.raw.replaceAll("\r\n", "\n"))
    )
      fail(
        "Task source differs from the committed file: " +
          source.path +
          ". Commit it before starting.",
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
  const root = await safePath(task.repo, directory).catch(() =>
    fail(
      "Baseline directory is missing: " +
        directory +
        ". Complete prepare and commit its results before start.",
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
        fail("Baseline evidence must not be a symlink: " + rel);
      if (stat.isDirectory()) await inspect(file);
      else if (!stat.isFile() || !tracked.has(rel))
        fail(
          "Baseline file is not committed: " +
            rel +
            ". Commit it or move non-Git artifacts outside the baseline directory.",
        );
    }
  }
  await inspect(root);
  const read = async (name: string) => {
    try {
      await safePath(task.repo, join(directory, name));
      return await readAt(task.repo, commit, directory + "/" + name);
    } catch {
      fail(
        "Missing committed baseline evidence: " +
          directory +
          "/" +
          name +
          ". Generate and commit it before start.",
      );
    }
  };
  const report = await read("report.md");
  if (!report.trim())
    fail(
      directory +
        "/report.md is empty. Explain measured results and selected/excluded runs, then commit it.",
    );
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
    data.selected_runs.map(async (number) => ({
      number,
      metrics: readMetrics(await read("run-" + number + "/metrics.json"), {
        task,
      }),
    })),
  );
  const result = aggregateResult(data, task, runs);
  await assertBaselineUnchanged(task, commit);
  // No synthetic execution status: preparation selects runs and explains exclusions
  // in its report. File validation can recompute selected measurements, not prove exit codes.
  return {
    commit,
    directory: join(task.repo, directory),
    report_path: join(task.repo, directory, "report.md"),
    result: {
      primary: result.primary,
      auxiliary: result.auxiliary,
      selected_runs: result.selected_runs,
    },
  };
}

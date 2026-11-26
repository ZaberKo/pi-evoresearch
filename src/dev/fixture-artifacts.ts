import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { git } from "../git.js";
import type { Baseline, Worker } from "../protocol/index.js";
import type { FixtureEvent } from "./fixture-timeline.js";

export async function seedBaseline(directory: string) {
  const repo = join(directory, "repository");
  await mkdir(repo);
  await git(repo, ["init", "--quiet"]);
  await git(repo, ["config", "user.name", "EvoResearch demo"]);
  await git(repo, ["config", "user.email", "demo@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(
    join(repo, "model.json"),
    JSON.stringify({ architecture: "baseline" }),
  );
  await writeFile(join(repo, ".gitignore"), "/.evoresearch/\n");
  await git(repo, ["add", "model.json", ".gitignore"]);
  await git(repo, ["commit", "--quiet", "-m", "Prepare demo model"]);
  const initialCommit = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const branch = "evo-baseline-" + initialCommit.slice(0, 7);
  await git(repo, ["switch", "--quiet", "-c", branch]);
  const output = join(repo, branch, "run-1");
  await mkdir(output, { recursive: true });
  const metrics = {
    primary: { accuracy: 0.7, latency_ms: 50, memory_mb: 500 },
    auxiliary: { p95_latency_ms: 62, notes: "Prepared baseline" },
  };
  const result = {
    selected_runs: [1],
    primary: metrics.primary,
    auxiliary: { ...metrics.auxiliary, notes: [metrics.auxiliary.notes] },
  };
  await writeFile(
    join(output, "metrics.json"),
    JSON.stringify(metrics, null, 2),
  );
  await writeFile(
    join(repo, branch, "result.json"),
    JSON.stringify(result, null, 2),
  );
  await git(repo, ["add", branch]);
  await git(repo, [
    "commit",
    "--quiet",
    "-m",
    "Save demo baseline measurements",
  ]);
  const baseline: Baseline = {
    commit: (await git(repo, ["rev-parse", "HEAD"])).trim(),
    directory: join(repo, branch),
    result,
  };
  return { repo, branch, baseline };
}

export async function saveWorkerArtifact(
  worker: Worker,
  path: string,
  message: string,
) {
  await git(worker.worktree_path, ["add", "-f", "--", path]);
  await git(worker.worktree_path, ["commit", "--quiet", "-m", message]);
  return (await git(worker.worktree_path, ["rev-parse", "HEAD"])).trim();
}

export type RecordFixtureCommit = (entry: {
  worker: Worker;
  at: number;
  message: string;
  files: Record<string, string>;
  parent?: string;
  retainedRef?: string;
}) => string;

/** Keep real Git history and readable files for bulk samples without checking out ancestor trees. */
export async function importFixtureHistory(
  repo: string,
  generate: (commit: RecordFixtureCommit) => Iterable<FixtureEvent>,
): Promise<FixtureEvent[]> {
  let count = 0;
  const commands: string[] = [];
  const data = (content: string) =>
    `data ${Buffer.byteLength(content)}\n${content}\n`;
  const commit: RecordFixtureCommit = ({
    worker,
    at,
    message,
    files,
    parent,
    retainedRef,
  }) => {
    const mark = `:${++count}`;
    const time = Math.floor(at / 1000);
    commands.push(
      `commit refs/heads/${worker.branch}\nmark ${mark}\n`,
      `committer EvoResearch demo <demo@example.invalid> ${time} +0000\n`,
      data(message + "\n"),
    );
    if (parent) commands.push(`from ${parent}\n`);
    for (const [path, content] of Object.entries(files)) {
      const local = join(worker.worktree_path, path);
      mkdirSync(dirname(local), { recursive: true });
      writeFileSync(local, content);
      commands.push(`M 100644 inline ${path}\n`, data(content));
    }
    commands.push("\n");
    if (retainedRef) commands.push(`reset ${retainedRef}\nfrom ${mark}\n\n`);
    commands.push(`get-mark ${mark}\n`);
    return mark;
  };

  // A Worker record changes in place during simulation. Preserve each event's
  // fields and resolve its temporary Git marks before writing any of them to SQLite.
  const timeline = Array.from(generate(commit), (event) =>
    structuredClone(event),
  );
  commands.push("done\n");
  const imported = spawnSync("git", ["fast-import", "--quiet", "--done"], {
    cwd: repo,
    input: commands.join(""),
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (imported.error) throw imported.error;
  if (imported.status !== 0)
    throw new Error(
      "Failed to import fixture Git history. " + imported.stderr.trim(),
    );
  const commits = imported.stdout.trim().split("\n");
  if (
    commits.length !== count ||
    commits.some((sha) => !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha))
  )
    throw new Error("Fixture Git import did not resolve all commit marks");

  function resolveCommit(value: string): string {
    if (!value.startsWith(":")) return value;
    const resolved = commits[Number(value.slice(1)) - 1];
    if (!resolved) throw new Error("Unknown fixture commit mark " + value);
    return resolved;
  }
  for (const { worker, review, evaluation } of timeline) {
    if (worker) {
      worker.parent_commit = resolveCommit(worker.parent_commit);
      if (worker.final_commit)
        worker.final_commit = resolveCommit(worker.final_commit);
    }
    if (review) review.reviewed_commit = resolveCommit(review.reviewed_commit);
    if (evaluation) {
      evaluation.code_commit = resolveCommit(evaluation.code_commit);
      if (evaluation.output_commit)
        evaluation.output_commit = resolveCommit(evaluation.output_commit);
    }
  }
  await git(repo, ["pack-refs", "--all"]);
  return timeline;
}

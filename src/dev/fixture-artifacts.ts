import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../git.js";
import type { Baseline, Worker } from "../protocol/index.js";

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

import { afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, head } from "../../src/git.js";
import { parseTask } from "../../src/task/index.js";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { subagentsPackagePath } from "../support/research-session.js";

/** Own a prepared baseline repository and its isolated Pi configuration. */
export function useBaselineProject() {
  const roots: string[] = [];

  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    for (const root of roots.splice(0))
      await rm(root, { recursive: true, force: true });
  });

  async function fixture(repoName?: string) {
    const root = await mkdtemp(join(tmpdir(), "evo-baseline-"));
    roots.push(root);
    const agentDir = await mkdtemp(join(tmpdir(), "evo-baseline-agent-"));
    roots.push(agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [subagentsPackagePath] }),
    );
    const repo = repoName ? join(root, repoName) : root;
    await mkdir(repo, { recursive: true });
    await git(repo, ["init", "--quiet"]);
    await git(repo, ["config", "user.name", "Test"]);
    await git(repo, ["config", "user.email", "test@example.invalid"]);
    await writeFile(join(repo, "model.py"), 'print("model")\n');
    await writeFile(
      join(repo, ".gitignore"),
      "data.txt\ncache/\n*.bin\n.evoresearch/\n",
    );
    await writeFile(
      join(repo, ".gitattributes"),
      "*.ckpt filter=lfs diff=lfs merge=lfs -text\n",
    );
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "original"]);
    const original = await head(repo),
      branch = "evo-baseline-" + original.slice(0, 7);
    await git(repo, ["switch", "-c", branch]);
    const taskPath = join(repo, "research.md"),
      researchSpecPath = join(repo, "research_spec.json");
    await writeFile(join(repo, "data.txt"), "fixed input");
    await writeFile(
      taskPath,
      `---\nbase_branch: ${branch}\n---\n# Optimize model\n\n## Research task\n\n### Goal\nMinimize held-out loss using the prepared evaluator.\n\n## Evaluation\nRun the prepared evaluator with fixed data and record real measurements.\n`,
    );
    const spec = researchSpecDocument({ loss: "min" }, ["memory", "note"], {
      memory: "min",
    });
    await writeFile(researchSpecPath, JSON.stringify(spec));
    const directory = join(repo, branch),
      result = join(directory, "result.json");
    const metric = (loss: number) => ({
      primary: { loss },
      auxiliary: { memory: loss * 10, note: "Observed" },
    });
    for (const [number, loss] of [
      [1, 4],
      [2, 2],
    ]) {
      await mkdir(join(directory, "run-" + number), { recursive: true });
      await writeFile(
        join(directory, "run-" + number, "metrics.json"),
        JSON.stringify(metric(loss!)),
      );
    }
    await writeFile(
      result,
      JSON.stringify({
        primary: { loss: 3 },
        auxiliary: { memory: 30, note: ["Observed", "Observed"] },
        selected_runs: [1, 2],
      }),
    );
    const commit = async () => {
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "--quiet", "-m", "prepared baseline"]);
    };
    await commit();
    const task = await parseTask(taskPath, repo);
    return {
      agentDir,
      repo,
      original,
      branch,
      directory,
      taskPath,
      researchSpecPath,
      spec,
      task,
      result,
      metric,
      commit,
    };
  }
  return { roots, fixture };
}

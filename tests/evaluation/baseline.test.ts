import { validateWorktree } from "../../src/evaluation/worktree.js";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, head, createWorktree, readAt } from "../../src/git.js";
import * as gitApi from "../../src/git.js";
import * as commands from "../../src/resources/commands.js";
import { checkTask, startResearch, statePath } from "../../src/client.js";
import * as tooling from "../../src/evaluation/tooling.js";
import { checkBaseline } from "../../src/evaluation/baseline.js";
import { parseTask } from "../../src/task/index.js";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import type { Worker } from "../../src/protocol/index.js";
import { subagentsPackagePath } from "../support/research-session.js";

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

it.skipIf(process.platform === "win32")(
  "preserves whitespace in repository paths and literal backslashes in evidence names",
  async () => {
    const f = await fixture(
      'repo "quoted" $(not-a-command)\nwith trailing space ',
    );
    const evidence = join(f.directory, "run-1", "literal\\name [1].txt");
    await writeFile(evidence, "evidence");
    await f.commit();
    const checked = await checkTask(f.repo);
    expect(checked.repo).toBe(f.repo);
    expect(checked.baseline.directory).toBe(f.directory);
  },
);

it("checks committed Markdown, spec and plain baseline files at the final branch HEAD", async () => {
  const f = await fixture();
  const checked = await checkTask(f.repo);
  expect(checked.baseline).toMatchObject({
    directory: f.directory,
    commit: await head(f.repo),
    result: {
      primary: { loss: 3 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [1, 2],
    },
  });
  expect(checked.baseline.commit).not.toBe(f.original);
  expect(checked.baseline).not.toHaveProperty("inputs");
  expect(checked.tooling.git).toMatch(/^git version/);
  expect(checked.tooling.git_lfs).toMatch(/^git-lfs/);

  expect(checked.baseline).not.toHaveProperty("report_path");
  await expect(
    readFile(join(f.directory, "executions.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    readFile(join(f.directory, "run-1", "execution.log")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("check/start identify the current Git repository before reading task files", async () => {
  const f = await fixture();
  const directory = await mkdtemp(join(tmpdir(), "evo-copied-task-"));
  roots.push(directory);
  const file = join(directory, "research.md");
  await writeFile(file, f.task.raw);
  await writeFile(join(directory, "research_spec.json"), f.task.spec.raw);
  for (const run of [checkTask, startResearch]) {
    await expect(run(directory)).rejects.toThrow(
      `Cannot determine the Git repository root from ${directory}`,
    );
  }
  expect(await readFile(file, "utf8")).toBe(f.task.raw);
  expect((await git(f.repo, ["status", "--porcelain"])).trim()).toBe("");
  await expect(readFile(statePath())).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks root task files from a subdirectory and ignores a nested task file", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache", "nested");
  await mkdir(nested, { recursive: true });
  await writeFile(
    join(nested, "research.md"),
    "This is not the project's task.",
  );
  const checked = await checkTask(nested);
  expect(checked.repo).toBe(f.repo);
  expect(checked.path).toBe(f.taskPath);
  expect(checked.baseline.directory).toBe(f.directory);
});

it("requires the Git root's own project resource trust when invoked from a subdirectory", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache");
  const extensions = join(f.repo, ".pi", "extensions");
  await mkdir(nested);
  await mkdir(extensions, { recursive: true });
  await writeFile(join(extensions, "project.js"), "export default () => {};");
  await f.commit();
  expect((await checkTask(nested, true)).projectTrusted).toBe(false);
  const trust = new ProjectTrustStore(f.agentDir);
  trust.set(f.repo, true);
  expect((await checkTask(nested, true)).projectTrusted).toBe(true);
  expect((await checkTask(nested, false)).projectTrusted).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "resolves a symlinked Pi working directory to the same project root",
  async () => {
    const f = await fixture();
    const aliases = await mkdtemp(join(tmpdir(), "evo-project-alias-"));
    roots.push(aliases);
    const alias = join(aliases, "project");
    await symlink(f.repo, alias, "dir");
    const checked = await checkTask(alias);
    expect(checked.repo).toBe(f.repo);
    expect(checked.path).toBe(f.taskPath);
  },
);

it("uses a nested Git repository rather than its parent project's task", async () => {
  const f = await fixture();
  const nested = join(f.repo, "cache", "separate-project");
  await mkdir(nested, { recursive: true });
  await git(nested, ["init", "--quiet"]);
  await expect(checkTask(nested)).rejects.toThrow(
    `Cannot read research task ${join(nested, "research.md")}`,
  );
});

it("check/start report the root task path when the repository has no task", async () => {
  const root = await mkdtemp(join(tmpdir(), "evo-no-task-"));
  roots.push(root);
  await git(root, ["init", "--quiet"]);
  const nested = join(root, "nested");
  await mkdir(nested);
  for (const run of [checkTask, startResearch]) {
    await expect(run(nested)).rejects.toThrow(
      `Cannot read research task ${join(root, "research.md")}`,
    );
  }
});

it.each(["research_spec.json", "run-1/metrics.json"])(
  "preserves the read failure for a committed %s",
  async (file) => {
    const f = await fixture();
    const path = file === "research_spec.json" ? file : f.branch + "/" + file;
    const original = gitApi.readCommittedText;
    vi.spyOn(gitApi, "readCommittedText").mockImplementation(
      (repo, commit, name) => {
        if (name === path) throw new Error("Local LFS object is damaged");
        return original(repo, commit, name);
      },
    );
    await expect(checkBaseline(f.task)).rejects.toThrow(
      /Cannot read committed.*Local LFS object is damaged/,
    );
  },
);

it("identifies the run file containing invalid measurement JSON", async () => {
  const f = await fixture();
  const file = join(f.directory, "run-2/metrics.json");
  await writeFile(file, "{");
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    `Invalid baseline measurement ${file}: metrics.json is not complete JSON`,
  );
});

it.each(["version", "filter"])(
  "retains the actual reason for a Git LFS %s check failure",
  async (stage) => {
    const f = await fixture();
    const execute = commands.executeCommand;
    vi.spyOn(commands, "executeCommand").mockImplementation(
      (command, args, options) => {
        if (
          (stage === "version" &&
            args.includes("lfs") &&
            args.includes("version")) ||
          (stage === "filter" && args.includes("filter.lfs.clean"))
        )
          return Promise.reject(
            Object.assign(new Error("Git configuration is unreadable"), {
              code: 128,
            }),
          );
        return execute(command, args, options);
      },
    );
    await expect(
      tooling.checkTooling(f.repo, await head(f.repo)),
    ).rejects.toThrow(
      stage === "version"
        ? /Cannot run git lfs version.*Git configuration is unreadable/
        : /Cannot read the Git LFS filter configuration.*Git configuration is unreadable/,
    );
  },
);

it.each(["metrics.json", "result.json", "*.json", "*.md", ".gitignore"])(
  "validates baseline sources and measurements under the Git LFS rule %s",
  async (pattern) => {
    const f = await fixture();
    await git(f.repo, ["lfs", "install", "--local"]);
    await writeFile(
      join(f.repo, ".gitattributes"),
      pattern + " filter=lfs diff=lfs merge=lfs -text\n",
    );
    await git(f.repo, ["add", "--renormalize", "."]);
    await f.commit();
    const measurements = [1, 2].map(
      (number) => f.branch + "/run-" + number + "/metrics.json",
    );
    const result = f.branch + "/result.json";
    const paths =
      pattern === "*.json"
        ? ["research_spec.json", ...measurements, result]
        : pattern === "*.md"
          ? ["research.md"]
          : pattern === ".gitignore"
            ? [".gitignore"]
            : pattern === "metrics.json"
              ? measurements
              : [result];
    for (const path of paths)
      expect(await readAt(f.repo, await head(f.repo), path)).toContain(
        "version https://git-lfs.github.com/spec/v1",
      );
    const checked =
      pattern === ".gitignore"
        ? (await checkTask(f.repo)).baseline
        : await checkBaseline(f.task);
    expect(checked).toMatchObject({
      result: {
        primary: { loss: 3 },
        auxiliary: { memory: 30, note: ["Observed", "Observed"] },
        selected_runs: [1, 2],
      },
    });
  },
);

it.each([{}, { packages: [{ source: subagentsPackagePath, extensions: [] }] }])(
  "check/start reject a missing or disabled required plugin (%j)",
  async (settings) => {
    const f = await fixture();
    await writeFile(
      join(f.agentDir, "settings.json"),
      JSON.stringify(settings),
    );
    await expect(checkTask(f.repo)).rejects.toThrow(
      "pi install npm:pi-subagents",
    );
    await expect(startResearch(f.repo)).rejects.toThrow(
      "pi install npm:pi-subagents",
    );
    await expect(readFile(statePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.each(["model.py", "research.md", "research_spec.json"])(
  "check/start reject dirty %s without editing the worktree",
  async (file) => {
    const f = await fixture();
    await writeFile(
      join(f.repo, file),
      (await readFile(join(f.repo, file), "utf8")) + "\n",
    );
    const before = await git(f.repo, ["status", "--porcelain"]);
    await expect(checkTask(f.repo)).rejects.toThrow(
      "Working tree is not clean",
    );
    await expect(startResearch(f.repo)).rejects.toThrow(
      "Working tree is not clean",
    );
    expect(await git(f.repo, ["status", "--porcelain"])).toBe(before);
  },
);

it("checks the named branch and permits other committed baseline archives", async () => {
  const f = await fixture();
  await mkdir(join(f.repo, "evo-baseline-0000000"));
  await writeFile(
    join(f.repo, "evo-baseline-0000000", "result.json"),
    "old archive",
  );
  await f.commit();
  await expect(checkBaseline(f.task)).resolves.toMatchObject({
    commit: await head(f.repo),
  });
  await git(f.repo, ["switch", "-c", "other"]);
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "Expected current branch " + f.branch,
  );
  await git(f.repo, ["checkout", "--detach"]);
  await expect(checkBaseline(f.task)).rejects.toThrow("detached HEAD");
});

it.each(["commit", "branch", "dirty"])(
  "start rejects a %s change during tooling preflight before creating research state",
  async (change) => {
    const f = await fixture();
    const checkTooling = tooling.checkTooling;
    vi.spyOn(tooling, "checkTooling").mockImplementationOnce(
      async (...args) => {
        const result = await checkTooling(...args);
        if (change === "commit")
          await git(f.repo, [
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "concurrent change",
          ]);
        else if (change === "branch")
          await git(f.repo, ["switch", "-c", "concurrent-branch"]);
        else await writeFile(join(f.repo, "model.py"), "uncommitted change\n");
        return result;
      },
    );
    await expect(startResearch(f.repo)).rejects.toThrow(
      change === "commit"
        ? "HEAD changed during preflight"
        : change === "branch"
          ? "Expected current branch"
          : "Working tree is not clean",
    );
    await expect(readFile(statePath())).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(f.repo, ".evoresearch"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("freezes the final commit without treating the branch suffix as measurement provenance", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "model.py"), "final prepared implementation\n");
  await f.commit();
  const baseline = await checkBaseline(f.task);
  expect(baseline.commit).toBe(await head(f.repo));
  expect(baseline.commit.slice(0, 7)).not.toBe(
    f.branch.slice("evo-baseline-".length),
  );
  expect(baseline).not.toHaveProperty("code_commit");
});

it("rejects untracked files, including ignored evidence, while permitting ignored caches outside the baseline", async () => {
  const f = await fixture();
  await mkdir(join(f.repo, "cache"));
  await writeFile(join(f.repo, "cache", "cache.bin"), "cache");
  await expect(checkBaseline(f.task)).resolves.toBeTruthy();
  await writeFile(join(f.repo, "unrelated.txt"), "unrelated");
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /Working tree is not clean[\s\S]*unrelated.txt/,
  );
  await rm(join(f.repo, "unrelated.txt"));
  await writeFile(join(f.directory, "weights.bin"), "weights");
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /weights.bin.*Commit the prepared code, task files, configuration and all outputs under evo-baseline-/,
  );
  await git(f.repo, ["add", "-f", f.branch + "/weights.bin"]);
  await git(f.repo, ["commit", "--quiet", "-m", "track baseline artifact"]);
  await expect(checkBaseline(f.task)).resolves.toBeTruthy();
});

it("requires ignored baseline logs to be committed and accepts run-directory exceptions", async () => {
  const f = await fixture();
  const ignorePath = join(f.repo, ".gitignore");
  await writeFile(
    ignorePath,
    (await readFile(ignorePath, "utf8")) + "*.log\nlogs/\n",
  );
  await f.commit();
  const run = join(f.directory, "run-1");
  await mkdir(join(run, "0", "logs"), { recursive: true });
  const logs = [
    "execution.log",
    "0/evoresearch_train.log",
    "0/logs/progress.txt",
  ];
  for (const log of logs) await writeFile(join(run, log), "measurement log\n");
  expect((await git(f.repo, ["status", "--porcelain"])).trim()).toBe("");
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /Baseline file is not committed:.*If .gitignore excludes experiment outputs, add exceptions/,
  );
  await writeFile(
    ignorePath,
    (await readFile(ignorePath, "utf8")) + "!/evo-*/\n!/evo-*/**\n",
  );
  await f.commit();
  const committed = await git(f.repo, [
    "ls-tree",
    "-r",
    "--name-only",
    "HEAD",
    "--",
    f.branch,
  ]);
  for (const log of logs)
    expect(committed).toContain(f.branch + "/run-1/" + log);
  await expect(checkBaseline(f.task)).resolves.toBeTruthy();
});

it("requires the committed gitignore to hide research state", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".gitignore"), "data.txt\ncache/\n*.bin\n");
  await f.commit();
  await expect(checkTask(f.repo)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n!/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.repo)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.repo)).resolves.toBeTruthy();
});

it.skipIf(process.platform === "win32")(
  "rejects a committed symlink even when its target text looks like an ignore rule",
  async () => {
    const f = await fixture();
    await rm(join(f.repo, ".gitignore"));
    await symlink("/.evoresearch/", join(f.repo, ".gitignore"));
    await git(f.repo, ["add", "--", ".gitignore"]);
    await git(f.repo, ["commit", "-qm", "symlinked ignore"]);
    await expect(
      tooling.checkTooling(f.repo, await head(f.repo)),
    ).rejects.toThrow(/does not ignore/);
  },
);

it("validates real LFS pointers through Git, including attribute macros and overrides", async () => {
  const f = await fixture();
  await git(f.repo, ["lfs", "install", "--local"]);
  const artifact = f.branch + "/run-1/checkpoint.pt";
  await writeFile(
    join(f.repo, ".gitattributes"),
    "[attr]large filter=lfs diff=lfs merge=lfs -text\n*.pt large\n",
  );
  await writeFile(join(f.repo, artifact), "checkpoint payload\n");
  await f.commit();
  expect(await git(f.repo, ["show", "HEAD:" + artifact])).toContain(
    "version https://git-lfs.github.com/spec/v1",
  );
  await expect(
    tooling.checkTooling(f.repo, await head(f.repo)),
  ).resolves.toHaveProperty("git_lfs");

  // A plain blob under an effective LFS rule must be rejected by native Git LFS.
  const plain = (
    await git(f.repo, ["hash-object", "-w", "--no-filters", artifact])
  ).trim();
  await git(f.repo, [
    "update-index",
    "--cacheinfo",
    "100644," + plain + "," + artifact,
  ]);
  await git(f.repo, ["commit", "-qm", "invalid plain artifact"]);
  await expect(
    tooling.checkTooling(f.repo, await head(f.repo)),
  ).rejects.toThrow("Git LFS integrity validation failed");

  // Later overrides are interpreted by Git, not by finding the text filter=lfs.
  await writeFile(
    join(f.repo, ".gitattributes"),
    "*.pt filter=lfs\n*.pt -filter\n",
  );
  await f.commit();
  await expect(
    tooling.checkTooling(f.repo, await head(f.repo)),
  ).resolves.toHaveProperty("git_lfs");
});

it("requires committed companion spec even if Git ignores it", async () => {
  const f = await fixture();
  await git(f.repo, ["rm", "--cached", "research_spec.json"]);
  await writeFile(
    join(f.repo, ".gitignore"),
    (await readFile(join(f.repo, ".gitignore"), "utf8")) +
      "research_spec.json\n",
  );
  await f.commit();
  await expect(checkTask(f.repo)).rejects.toThrow(
    /Cannot read committed task source.*research_spec.json/,
  );
});

it("rejects a stale parsed task or spec object after committed source changes", async () => {
  const f = await fixture();
  await writeFile(f.researchSpecPath, JSON.stringify(f.spec, null, 2));
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /Task source differs.*research_spec.json/,
  );
  const fresh = await parseTask(f.taskPath, f.repo);
  await expect(checkBaseline(fresh)).resolves.toBeTruthy();
  await writeFile(f.taskPath, f.task.raw + "\nMore background.\n");
  await f.commit();
  await expect(checkBaseline(fresh)).rejects.toThrow(
    /Task source differs.*research.md/,
  );
});

it.each([
  ["invalid JSON", "{", /complete JSON/],
  [
    "wrong keys",
    JSON.stringify({
      primary: { typo: 3 },
      auxiliary: {},
      selected_runs: [1, 2],
    }),
    /result.json.*loss/,
  ],
  [
    "wrong mean",
    JSON.stringify({
      primary: { loss: 2 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [1, 2],
    }),
    /primary.loss.*mean 3.*received 2/,
  ],
  [
    "duplicate runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [1, 1],
    }),
    /duplicate|unique/i,
  ],
  [
    "empty runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [],
    }),
    /fewer than 1|nonempty/,
  ],
  [
    "descending runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [2, 1],
    }),
    /ascending/,
  ],
  [
    "missing evidence",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30, note: ["Observed", "Observed"] },
      selected_runs: [10],
    }),
    /run-10\/metrics.json/,
  ],
])("reports invalid baseline %s", async (_, content, message) => {
  const f = await fixture();
  await writeFile(f.result, content);
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(message);
});

it.each([
  {
    name: "wrong numeric auxiliary mean",
    auxiliary: { memory: 29, note: ["First run", "Second run"] },
    message: "auxiliary.memory must equal the mean 30",
  },
  {
    name: "reordered observations",
    auxiliary: { memory: 30, note: ["Second run", "First run"] },
    message: "auxiliary.note must preserve the original values",
  },
  {
    name: "missing observation slot",
    auxiliary: { memory: 30, note: ["First run"] },
    message: "auxiliary.note must preserve the original values",
  },
  {
    name: "invented null observation",
    auxiliary: { memory: 30, note: [null, "Second run"] },
    message: "auxiliary.note must preserve the original values",
  },
])(
  "check rejects $name without rewriting result.json",
  async ({ auxiliary, message }) => {
    const f = await fixture();
    for (const [number, loss, note] of [
      [1, 4, "First run"],
      [2, 2, "Second run"],
    ] as const)
      await writeFile(
        join(f.directory, `run-${number}/metrics.json`),
        JSON.stringify({
          primary: { loss },
          auxiliary: { memory: loss * 10, note },
        }),
      );
    const saved = JSON.stringify({
      primary: { loss: 3 },
      auxiliary,
      selected_runs: [1, 2],
    });
    await writeFile(f.result, saved);
    await f.commit();
    await expect(checkTask(f.repo)).rejects.toThrow(message);
    expect(await readFile(f.result, "utf8")).toBe(saved);
    expect((await git(f.repo, ["status", "--porcelain"])).trim()).toBe("");
  },
);

it("validates run measurements against the supplied JSON schema", async () => {
  const f = await fixture();
  await writeFile(
    join(f.directory, "run-2", "metrics.json"),
    JSON.stringify({ primary: { loss: "2" }, auxiliary: {} }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /metrics.json.*primary\/loss.*number/,
  );
});

it.each([null, undefined])(
  "rejects baseline runs with missing or null numeric observations (%s)",
  async (memory) => {
    const f = await fixture();
    await writeFile(
      join(f.directory, "run-2", "metrics.json"),
      JSON.stringify({
        primary: { loss: 2 },
        auxiliary: { memory, note: "Not measured" },
      }),
    );
    await f.commit();
    await expect(checkBaseline(f.task)).rejects.toThrow(/metrics.json.*memory/);
  },
);

it("reads only selected runs, leaving failed or older run exclusion to preparation", async () => {
  const f = await fixture();
  await mkdir(join(f.directory, "run-100"));
  await writeFile(
    join(f.directory, "run-100", "metrics.json"),
    "partial failed output",
  );
  await writeFile(
    f.result,
    JSON.stringify({
      primary: { loss: 2 },
      auxiliary: { memory: 20, note: ["Observed"] },
      selected_runs: [2],
    }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).resolves.toMatchObject({
    result: {
      primary: { loss: 2 },
      auxiliary: { memory: 20, note: ["Observed"] },
      selected_runs: [2],
    },
  });
});

it("preserves single-run qualitative observations as a list", async () => {
  const f = await fixture();
  await writeFile(
    f.result,
    JSON.stringify({
      primary: { loss: 2 },
      auxiliary: { memory: 20, note: ["Rewritten interpretation"] },
      selected_runs: [2],
    }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "must preserve the original values",
  );
});

it.each(["result.json", "run-1/metrics.json"])(
  "rejects missing committed %s",
  async (file) => {
    const f = await fixture();
    await rm(join(f.directory, file));
    await f.commit();
    await expect(checkBaseline(f.task)).rejects.toThrow(
      "Cannot read committed baseline file: " + join(f.directory, file),
    );
  },
);

it("rejects a missing baseline directory", async () => {
  const f = await fixture();
  await rm(f.directory, { recursive: true });
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "Cannot access baseline directory",
  );
});

it("protects inherited baseline files from Worker edits", async () => {
  const f = await fixture();
  const w = {
    worker_id: "abcdefghijkl",
    worktree_path: join(f.repo, ".evoresearch", "worker"),
    branch: "evo-abcdefghijkl",
    experiment_path: resolve(
      join(f.repo, ".evoresearch", "worker"),
      "evo-abcdefghijkl",
    ),
    parent_commit: await head(f.repo),
  } as Worker;
  await createWorktree(f.task, w);
  await writeFile(join(w.worktree_path, f.branch, "result.json"), "tampered");
  await expect(validateWorktree(w)).rejects.toThrow(
    "Ancestor records are immutable",
  );
});

it("rejects symlink evidence and hidden index changes", async () => {
  const f = await fixture();
  await symlink("../model.py", join(f.directory, "link"));
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(/symlink/);
  await rm(join(f.directory, "link"));
  await f.commit();
  await git(f.repo, ["update-index", "--assume-unchanged", "model.py"]);
  await writeFile(join(f.repo, "model.py"), "hidden");
  await expect(checkBaseline(f.task)).rejects.toThrow("assume-unchanged");
});

it.each(["missing", "corrupt"])(
  "rejects %s local LFS contents even when fetch filters exclude the file",
  async (condition) => {
    const f = await fixture();
    await git(f.repo, ["lfs", "install", "--local"]);
    const payload = "saved checkpoint contents\n";
    const artifact = join(f.repo, f.branch, "run-1", "checkpoint.ckpt");
    await writeFile(artifact, payload);
    await f.commit();
    const commit = await head(f.repo);
    await expect(tooling.checkTooling(f.repo, commit)).resolves.toHaveProperty(
      "git_lfs",
    );
    const oid = createHash("sha256").update(payload).digest("hex");
    const object = join(
      f.repo,
      ".git",
      "lfs",
      "objects",
      oid.slice(0, 2),
      oid.slice(2, 4),
      oid,
    );
    expect(await readFile(object, "utf8")).toBe(payload);
    if (condition === "missing") await rm(object);
    else await writeFile(object, "damaged payload");
    await git(f.repo, ["config", "lfs.fetchexclude", "*"]);
    await expect(tooling.checkTooling(f.repo, commit)).rejects.toThrow(
      "Git LFS integrity validation failed",
    );
  },
);

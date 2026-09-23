import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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
import { git, head, createWorktree, validateCandidate } from "../src/git.js";
import { checkTask, startResearch, statePath } from "../src/client.js";
import * as tooling from "../src/evaluation/tooling.js";
import { checkBaseline } from "../src/evaluation/baseline.js";
import { parseTask } from "../src/task/index.js";
import { researchSpecDocument } from "../src/dev/fixture-spec.js";
import type { Worker } from "../src/protocol/index.js";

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
    `---\nrepo: ${JSON.stringify(repo)}\nbase_branch: ${branch}\n---\n# Optimize model\n\n## Research task\n\n### Goal\nMinimize held-out loss using the prepared evaluator.\n\n## Evaluation\nRun the prepared evaluator with fixed data and record real measurements.\n`,
  );
  const spec = researchSpecDocument({ loss: "min" }, ["memory", "note"]);
  await writeFile(researchSpecPath, JSON.stringify(spec));
  const directory = join(repo, branch),
    report = join(directory, "report.md"),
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
    report,
    "# Baseline report\n\nRuns 1 and 2 succeeded on the final code. No runs were excluded. Mean loss 3.\n",
  );
  await writeFile(
    result,
    JSON.stringify({ ...metric(3), selected_runs: [1, 2] }),
  );
  const commit = async () => {
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "--quiet", "-m", "prepared baseline"]);
  };
  await commit();
  const task = await parseTask(taskPath);
  return {
    repo,
    original,
    branch,
    directory,
    taskPath,
    researchSpecPath,
    spec,
    task,
    report,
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
    const checked = await checkTask(f.taskPath);
    expect(checked.repo).toBe(f.repo);
    expect(checked.baseline.directory).toBe(f.directory);
  },
);

it("checks committed Markdown, spec and plain baseline files at the final branch HEAD", async () => {
  const f = await fixture();
  const checked = await checkTask(f.taskPath);
  expect(checked.baseline).toMatchObject({
    directory: f.directory,
    commit: await head(f.repo),
    result: { ...f.metric(3), selected_runs: [1, 2] },
  });
  expect(checked.baseline.commit).not.toBe(f.original);
  expect(checked.baseline).not.toHaveProperty("inputs");
  expect(checked.tooling.git).toMatch(/^git version/);
  expect(checked.tooling.git_lfs).toMatch(/^git-lfs/);
  expect(checked.tooling.lfs_patterns).toEqual(["*.ckpt"]);
  expect(await readFile(f.report, "utf8")).toMatch(/^# Baseline report/);
  await expect(
    readFile(join(f.directory, "executions.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(
    readFile(join(f.directory, "run-1", "execution.log")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["model.py", "research.md", "research_spec.json"])(
  "check/start reject dirty %s without editing the worktree",
  async (file) => {
    const f = await fixture();
    await writeFile(
      join(f.repo, file),
      (await readFile(join(f.repo, file), "utf8")) + "\n",
    );
    const before = await git(f.repo, ["status", "--porcelain"]);
    await expect(checkTask(f.taskPath)).rejects.toThrow(
      "Working tree is not clean",
    );
    await expect(startResearch(f.taskPath)).rejects.toThrow(
      "Working tree is not clean",
    );
    expect(await git(f.repo, ["status", "--porcelain"])).toBe(before);
  },
);

it("checks the named branch and permits other committed baseline archives", async () => {
  const f = await fixture();
  await mkdir(join(f.repo, "evo-baseline-0000000"));
  await writeFile(
    join(f.repo, "evo-baseline-0000000", "report.md"),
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
    const agentDir = await mkdtemp(join(tmpdir(), "evo-preflight-agent-"));
    roots.push(agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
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
    await expect(startResearch(f.taskPath)).rejects.toThrow(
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
  await writeFile(
    f.report,
    "# Final baseline\nThe preparation Agent verified these runs after its last implementation change.\n",
  );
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
  await expect(checkBaseline(f.task)).rejects.toThrow(/weights.bin.*Commit it/);
  await git(f.repo, ["add", "-f", f.branch + "/weights.bin"]);
  await git(f.repo, ["commit", "--quiet", "-m", "track baseline artifact"]);
  await expect(checkBaseline(f.task)).resolves.toBeTruthy();
});

it("requires the committed gitignore to hide research state", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".gitignore"), "data.txt\ncache/\n*.bin\n");
  await f.commit();
  await expect(checkTask(f.taskPath)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n!/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.taskPath)).rejects.toThrow(
    /does not ignore \/\.evoresearch\//,
  );
  await writeFile(
    join(f.repo, ".gitignore"),
    "data.txt\ncache/\n*.bin\n/.evoresearch/\n",
  );
  await f.commit();
  await expect(checkTask(f.taskPath)).resolves.toBeTruthy();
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

it("requires committed Git LFS patterns for experiment artifacts", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, ".gitattributes"), "*.md text\n");
  await f.commit();
  await expect(checkTask(f.taskPath)).rejects.toThrow(
    /No Git LFS patterns are committed in \.gitattributes/,
  );
  await expect(startResearch(f.taskPath)).rejects.toThrow(
    /No Git LFS patterns/,
  );
  await writeFile(
    join(f.repo, ".gitattributes"),
    "*.md text\nevo-*/run-*/*.pt filter=lfs diff=lfs merge=lfs -text\n",
  );
  await f.commit();
  expect((await checkTask(f.taskPath)).tooling.lfs_patterns).toEqual([
    "evo-*/run-*/*.pt",
  ]);
});

it.each([
  "# *.pt filter=lfs\n  # *.bin filter=lfs\n",
  '"filename filter=lfs" text\n',
  "[attr]large filter=lfs\n",
  "!*.pt filter=lfs\n",
  "*.pt filter=lfs !filter\n",
  "*.pt filter=lfs -filter=lfs\n",
  "*.pt filter=lfs # inline comments are not supported\n",
  '"unfinished pattern filter=lfs\n',
])(
  "does not accept a non-rule as a committed LFS pattern: %s",
  async (attributes) => {
    const f = await fixture();
    await writeFile(join(f.repo, ".gitattributes"), attributes);
    await f.commit();
    await expect(
      tooling.checkTooling(f.repo, await head(f.repo)),
    ).rejects.toThrow("No Git LFS patterns are committed");
  },
);

it("preserves complete C-quoted LFS patterns and agrees with Git's attribute parsing", async () => {
  const f = await fixture();
  const patterns = ['"check points/*.pt"', '"check\\040points/*.bin"'];
  await writeFile(
    join(f.repo, ".gitattributes"),
    patterns[0] + " filter=lfs diff=lfs -text\n" + patterns[1] + "filter=lfs\n",
  );
  await f.commit();
  expect(
    (await tooling.checkTooling(f.repo, await head(f.repo))).lfs_patterns,
  ).toEqual(patterns);
  expect(
    await git(f.repo, [
      "check-attr",
      "filter",
      "--",
      "check points/model.pt",
      "check points/model.bin",
    ]),
  ).toBe(
    "check points/model.pt: filter: lfs\ncheck points/model.bin: filter: lfs\n",
  );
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
  await expect(checkTask(f.taskPath)).rejects.toThrow(
    /Task source is not committed.*research_spec.json/,
  );
});

it("rejects a stale parsed task or spec object after committed source changes", async () => {
  const f = await fixture();
  await writeFile(f.researchSpecPath, JSON.stringify(f.spec, null, 2));
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    /Task source differs.*research_spec.json/,
  );
  const fresh = await parseTask(f.taskPath);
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
      auxiliary: { memory: 30 },
      selected_runs: [1, 2],
    }),
    /primary.loss.*mean 3.*received 2/,
  ],
  [
    "duplicate runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30 },
      selected_runs: [1, 1],
    }),
    /duplicate|unique/i,
  ],
  [
    "empty runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30 },
      selected_runs: [],
    }),
    /fewer than 1|nonempty/,
  ],
  [
    "descending runs",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30 },
      selected_runs: [2, 1],
    }),
    /ascending/,
  ],
  [
    "missing evidence",
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: 30 },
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

it("refuses numeric auxiliary aggregation when one selected run lacks the numeric value", async () => {
  const f = await fixture();
  await writeFile(
    join(f.directory, "run-2", "metrics.json"),
    JSON.stringify({
      primary: { loss: 2 },
      auxiliary: { memory: null, note: "Not measured" },
    }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "Cannot report a numeric mean",
  );
  await writeFile(
    f.result,
    JSON.stringify({
      primary: { loss: 3 },
      auxiliary: { memory: null, note: "Memory is unavailable for one run" },
      selected_runs: [1, 2],
    }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).resolves.toMatchObject({
    result: { primary: { loss: 3 }, auxiliary: { memory: null } },
  });
});

it("reads only selected runs, leaving failed or older run exclusion to preparation", async () => {
  const f = await fixture();
  await mkdir(join(f.directory, "run-100"));
  await writeFile(
    join(f.directory, "run-100", "metrics.json"),
    "partial failed output",
  );
  await writeFile(
    f.result,
    JSON.stringify({ ...f.metric(2), selected_runs: [2] }),
  );
  await writeFile(
    f.report,
    "# Baseline\nRun 1 is from an older implementation; run 2 succeeded; run 100 failed.\n",
  );
  await f.commit();
  await expect(checkBaseline(f.task)).resolves.toMatchObject({
    result: { ...f.metric(2), selected_runs: [2] },
  });
});

it("copies a single run's auxiliary observations unchanged", async () => {
  const f = await fixture();
  await writeFile(
    f.result,
    JSON.stringify({
      primary: { loss: 2 },
      auxiliary: { memory: 20, note: "Rewritten interpretation" },
      selected_runs: [2],
    }),
  );
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "auxiliary must copy the single selected run unchanged",
  );
});

it.each(["report.md", "result.json", "run-1/metrics.json"])(
  "rejects missing committed %s",
  async (file) => {
    const f = await fixture();
    await rm(join(f.directory, file));
    await f.commit();
    await expect(checkBaseline(f.task)).rejects.toThrow(
      "Missing committed baseline evidence: " + f.branch + "/" + file,
    );
  },
);

it("rejects an empty report and a missing baseline directory", async () => {
  const f = await fixture();
  await writeFile(f.report, " \n");
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow("report.md is empty");
  await rm(f.directory, { recursive: true });
  await f.commit();
  await expect(checkBaseline(f.task)).rejects.toThrow(
    "Baseline directory is missing",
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
  await writeFile(join(w.worktree_path, f.branch, "report.md"), "tampered");
  await expect(validateCandidate(f.task, w, true)).rejects.toThrow(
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

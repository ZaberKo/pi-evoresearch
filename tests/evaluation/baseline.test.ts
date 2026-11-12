import { useBaselineProject } from "../support/baseline-project.js";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { git, head, readAt } from "../../src/git.js";
import * as gitApi from "../../src/git.js";
import { checkTask, startResearch } from "../../src/client.js";
import * as tooling from "../../src/evaluation/tooling.js";
import { checkBaseline } from "../../src/evaluation/baseline.js";
import { parseTask } from "../../src/task/index.js";

const { fixture } = useBaselineProject();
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

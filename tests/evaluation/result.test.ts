import { validateWorktree } from "../../src/evaluation/worktree.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import {
  mean,
  aggregateResult,
  buildWorkerResult,
} from "../../src/evaluation/result.js";
import { git, head } from "../../src/git.js";
import type {
  Evaluation,
  Research,
  Worker,
  Metrics,
} from "../../src/protocol/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";

const roots: string[] = [];
it("computes finite means without overflow or avoidable cancellation", () => {
  expect(mean([Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE])).toBe(
    Number.MAX_VALUE,
  );
  expect(mean([1e16, 1, -1e16])).toBeCloseTo(1 / 3, 12);
  expect(mean([0, 0])).toBe(0);
});
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evo-result-"));
  roots.push(root);
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Test"]);
  await writeFile(join(root, "model.txt"), "initial");
  await writeFile(join(root, ".gitignore"), "/.evoresearch/\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "--quiet", "-m", "initial"]);
  const commit = await head(root);
  const research = {
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["memory", "note"], {
        memory: "min",
      }),
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      primary: [{ key: "loss", direction: "min" }],
      auxiliary: [{ key: "memory", direction: "min" }, { key: "note" }],
    }),
  } as unknown as Research;
  const worker = {
    worker_id: "abcdefghijkl",
    branch: (await git(root, ["symbolic-ref", "--short", "HEAD"])).trim(),
    worktree_path: root,
    experiment_path: resolve(root, "evo-abcdefghijkl"),
    parent_commit: commit,
  } as Worker;
  const candidate = await validateWorktree(worker);
  const evaluations: Evaluation[] = [];
  async function run(loss: number, status: Evaluation["status"] = "succeeded") {
    const n = evaluations.length + 1,
      output = join(root, experimentRelativePath(worker), "run-" + n);
    await mkdir(output, { recursive: true });
    const metrics = {
      primary: { loss },
      auxiliary: { memory: loss * 10, note: "Observed run " + n },
    };
    await writeFile(join(output, "metrics.json"), JSON.stringify(metrics));
    await writeFile(join(output, "execution.log"), "Measured run " + n + "\n");
    const current = { commit: await head(root) };
    const e = {
      evaluation_id: "run-" + n,
      worker_id: worker.worker_id,
      run_number: n,
      status,
      candidate_commit: current.commit,

      exit_code: status === "succeeded" ? 0 : 1,
      error: status === "succeeded" ? null : "failed",
      metrics,
      output_directory: output,
    } as unknown as Evaluation;
    evaluations.push(e);
    return e;
  }
  const build = async (commitEvidence = true) => {
    if (commitEvidence) {
      await git(root, ["add", experimentRelativePath(worker)]);
      await git(root, [
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "record evidence",
      ]);
    }
    return buildWorkerResult(
      research,
      worker,
      { commit: await head(root) },
      evaluations,
    );
  };
  return { root, research, worker, candidate, evaluations, run, build };
}

it("builds all successful final-code measurements without Agent-authored results", async () => {
  const f = await fixture();
  await f.run(0, "failed");
  await f.run(0.2);
  await f.run(0.4);
  await f.run(0, "failed");
  const result = await f.build();
  expect(result.selected_runs).toEqual([2, 3]);
  expect(result.primary.loss).toBeCloseTo(0.3, 15);
  expect(result.auxiliary.memory).toBe(3);
  expect(result.auxiliary.note).toEqual(["Observed run 2", "Observed run 3"]);
});

it("preserves nested objects, arrays, strings, booleans and null in run order, including one run", () => {
  const task = {
    primary: [{ key: "loss" }],
    auxiliary: [
      "dict",
      "array",
      "text",
      "flag",
      "nullable",
      "partial",
      "absent",
    ].map((key) => ({ key })),
    spec: researchSpecFixture({ loss: "min" }, [
      "dict",
      "array",
      "text",
      "flag",
      "nullable",
      "partial",
      "absent",
    ]),
  } as any;
  const first: Metrics = {
    primary: { loss: 1 },
    auxiliary: {
      dict: { a: 1, nested: { b: 2 } },
      array: [1, 2],
      text: "a",
      flag: true,
      nullable: null,
      partial: "observed",
    },
  };
  const second: Metrics = {
    primary: { loss: 3 },
    auxiliary: {
      dict: { a: 9, other: 4 },
      array: [3],
      text: "b",
      flag: false,
      nullable: null,
    },
  };
  const single = aggregateResult(task, [{ number: 2, metrics: first }]);
  expect(single.auxiliary.dict).toEqual([first.auxiliary.dict]);
  expect(single.auxiliary.partial).toEqual(["observed"]);
  const result = aggregateResult(task, [
    { number: 2, metrics: first },
    { number: 4, metrics: second },
  ]);
  expect(result).toEqual({
    primary: { loss: 2 },
    auxiliary: {
      dict: [first.auxiliary.dict, second.auxiliary.dict],
      array: [[1, 2], [3]],
      text: ["a", "b"],
      flag: [true, false],
      nullable: [null, null],
      partial: ["observed", null],
      absent: [null, null],
    },
    selected_runs: [2, 4],
  });
  (result.auxiliary.dict as any[])[0].a = 100;
  expect((first.auxiliary.dict as any).a).toBe(1);
  expect(() =>
    aggregateResult(task, [
      { number: 2, metrics: first },
      { number: 2, metrics: second },
    ]),
  ).toThrow("ascending");
  expect(() => aggregateResult(task, [])).toThrow("No successful runs");
});

it("rejects tampered sources and unresolved executions", async () => {
  const f = await fixture();
  const e = await f.run(0.2);
  const path = join(e.output_directory, "metrics.json");
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replace("0.2", "0.1"));
  await expect(f.build()).rejects.toThrow("Metrics changed");
  await writeFile(path, original);
  await f.run(0, "unknown");
  await expect(f.build()).rejects.toThrow("resolve all executions");
});

it("requires selected measurements committed unchanged", async () => {
  const f = await fixture();
  const e = await f.run(0.2);
  const path = experimentRelativePath(f.worker) + "/run-1/metrics.json";
  await expect(f.build(false)).rejects.toThrow("Commit " + path);
  const original = await readFile(
    join(e.output_directory, "metrics.json"),
    "utf8",
  );
  await writeFile(join(f.root, path), original.replace("0.2", "0.1"));
  await git(f.root, ["add", path]);
  await git(f.root, ["commit", "-qm", "wrong evidence"]);
  await writeFile(join(f.root, path), original);
  await expect(f.build(false)).rejects.toThrow(
    "differs from its recorded measurement",
  );
  await expect(f.build()).resolves.toHaveProperty("primary.loss", 0.2);
});

it("preserves logs of successful runs, including empty logs and older versions", async () => {
  const f = await fixture();
  const first = await f.run(0.2);
  await writeFile(join(first.output_directory, "execution.log"), "");
  await expect(f.build()).resolves.toHaveProperty("selected_runs", [1]);
  await writeFile(join(f.root, "model.txt"), "revised");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "revised implementation"]);
  const second = await f.run(0.3);
  const log = join(second.output_directory, "execution.log");
  const original = await readFile(log, "utf8");
  await rm(log);
  await expect(f.build()).rejects.toThrow("run-2/execution.log");
  await writeFile(log, original);
  await expect(f.build()).resolves.toHaveProperty("selected_runs", [2]);
  await git(f.root, [
    "rm",
    experimentRelativePath(f.worker) + "/run-1/execution.log",
  ]);
  await git(f.root, ["commit", "-qm", "remove old log"]);
  await f.run(0.4);
  await expect(f.build()).rejects.toThrow("run-1/execution.log");
});

it("excludes old measurements after a committed change and revert", async () => {
  const f = await fixture();
  await f.run(0.1);
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "-qm", "preserve prior run"]);
  await writeFile(join(f.root, "model.txt"), "changed");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "change"]);
  await writeFile(join(f.root, "model.txt"), "initial");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "restore"]);
  await f.run(0.4);
  await expect(f.build()).resolves.toMatchObject({
    primary: { loss: 0.4 },
    selected_runs: [2],
  });
});

it("combines measurements separated only by evidence commits", async () => {
  const f = await fixture();
  await f.run(-0.2);
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "-qm", "evidence"]);
  await f.run(0.2);
  await expect(f.build()).resolves.toMatchObject({
    primary: { loss: 0 },
    selected_runs: [1, 2],
  });
});

it("requires new measurements after rewriting measured history", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "model.txt"), "changed implementation");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "implementation"]);
  const first = await f.run(0.1);
  await git(f.root, ["reset", "--soft", first.candidate_commit]);
  await git(f.root, ["commit", "--amend", "--quiet", "-m", "amended evidence"]);
  await expect(f.build()).rejects.toThrow("No successful runs");
  await f.run(0.4);
  await expect(f.build()).resolves.toHaveProperty("primary.loss", 0.4);
});

it("does not fall back to old successes when the final version only failed", async () => {
  const f = await fixture();
  await f.run(0.1);
  await writeFile(join(f.root, "model.txt"), "last version");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "last version"]);
  await f.run(0, "failed");
  await expect(f.build()).rejects.toThrow("No successful runs");
});

it("rejects implementation edits hidden among output records or index flags", async () => {
  const f = await fixture();
  await f.run(0.1);
  await writeFile(
    join(f.worker.experiment_path, "evaluate.py"),
    "print('changed')\n",
  );
  await expect(validateWorktree(f.worker)).rejects.toThrow(
    "Commit implementation",
  );
  await git(f.root, ["add", "."]);
  await git(f.root, ["commit", "-qm", "change evaluator"]);
  await expect(f.build()).rejects.toThrow("No successful runs");
  await git(f.root, ["update-index", "--assume-unchanged", "model.txt"]);
  await writeFile(join(f.root, "model.txt"), "hidden modification");
  await expect(validateWorktree(f.worker)).rejects.toThrow(
    "assume-unchanged/skip-worktree",
  );
});

it("keeps earlier successful measurements when an evidence-only successor run fails", async () => {
  const f = await fixture();
  await f.run(0.2);
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "-qm", "save first run"]);
  await f.run(0, "failed");
  await expect(f.build()).resolves.toMatchObject({
    selected_runs: [1],
    primary: { loss: 0.2 },
  });
});

it("selects the delivery's runs after returning to an earlier measured commit", async () => {
  const f = await fixture();
  const first = await f.run(0.2);
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "-qm", "save first run"]);
  await writeFile(join(f.root, "model.txt"), "different implementation");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "different implementation"]);
  await f.run(0.9);
  await git(f.root, ["reset", "--mixed", first.candidate_commit]);
  await git(f.root, ["restore", "model.txt"]);
  await expect(f.build()).resolves.toMatchObject({
    selected_runs: [1],
    primary: { loss: 0.2 },
  });
});

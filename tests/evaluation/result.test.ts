import { resolve } from "node:path";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../../src/dev/fixture-spec.js";
import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, head, validateCandidate } from "../../src/git.js";
import { mean, validateResult } from "../../src/evaluation/result.js";
import type { Evaluation, Research, Worker } from "../../src/protocol/index.js";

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
      spec: researchSpecFixture({ loss: "min" }, ["memory", "note"]),
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      primary: [{ key: "loss", direction: "min" }],
      auxiliary: [{ key: "memory" }, { key: "note" }],
    }),
  } as unknown as Research;
  const worker = {
    worker_id: "abcdefghijkl",
    branch: (await git(root, ["symbolic-ref", "--short", "HEAD"])).trim(),
    worktree_path: root,
    experiment_path: resolve(root, "evo-abcdefghijkl"),
    parent_commit: commit,
  } as Worker;
  const candidate = await validateCandidate(worker);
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
  const result = (selected_runs: number[], loss: number, memory: number) =>
    JSON.stringify({
      selected_runs,
      primary: { loss },
      auxiliary: {
        memory,
        note:
          selected_runs.length === 1
            ? "Observed run " + selected_runs[0]
            : "A summary of the measured observations",
      },
    });
  const validate = async (raw: string, commitEvidence = true) => {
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
    return validateResult(
      raw,
      research,
      worker,
      { commit: await head(root) },
      evaluations,
    );
  };
  return {
    root,
    research,
    worker,
    candidate,
    evaluations,
    run,
    result,
    validate,
  };
}

it("averages all successful final-code runs, retains text observations, and excludes failures even with metrics", async () => {
  const f = await fixture();
  await f.run(0, "failed");
  await f.run(0.2);
  await f.run(0.4);
  await f.run(0, "failed");
  await expect(
    f.validate(
      '{"primary":{"loss":0.2},"auxiliary":{"memory":2,"note":1e999},"selected_runs":[2]}',
    ),
  ).rejects.toThrow("finite JSON numbers");
  const result = await f.validate(f.result([2, 3], 0.3, 3));
  expect(result.selected_runs).toEqual([2, 3]);
  const rounded = await f.validate(
    f.result([2, 3], 0.30000000000001, 3.00000000000001),
  );
  expect(rounded.primary).toEqual(result.primary);
  expect(rounded.auxiliary.memory).toBe(result.auxiliary.memory);
  expect(result.auxiliary.note).toContain("summary");
  await expect(f.validate(f.result([1, 2, 3], 0.2, 2))).rejects.toThrow(
    "selected_runs",
  );
  await expect(f.validate(f.result([2], 0.2, 2))).rejects.toThrow(
    "selected_runs",
  );
  await expect(f.validate(f.result([2, 3], 0.2, 3))).rejects.toThrow(
    "must equal the mean",
  );
  await expect(f.validate(f.result([2, 3], 0.3, 2))).rejects.toThrow(
    "numeric mean",
  );
});
it("rejects tampered sources, duplicate run numbers and unresolved runs", async () => {
  const f = await fixture(),
    e = await f.run(0.2);
  await expect(f.validate(f.result([1, 1], 0.2, 2))).rejects.toThrow(
    "selected_runs",
  );
  const path = join(e.output_directory, "metrics.json"),
    original = await readFile(path, "utf8");
  await writeFile(path, original.replace("0.2", "0.1"));
  await expect(f.validate(f.result([1], 0.2, 2))).rejects.toThrow(
    "Metrics changed",
  );
  await writeFile(path, original);
  await f.run(0, "unknown");
  await expect(f.validate(f.result([1], 0.2, 2))).rejects.toThrow(
    "resolve all executions",
  );
});
it("requires selected measurement files to exist in the final commit with their measured values", async () => {
  const f = await fixture();
  const e = await f.run(0.2);
  const path = experimentRelativePath(f.worker) + "/run-1/metrics.json";

  await expect(f.validate(f.result([1], 0.2, 2), false)).rejects.toThrow(
    "Commit " + path + " before complete_worker()",
  );

  const original = await readFile(
    join(e.output_directory, "metrics.json"),
    "utf8",
  );
  await writeFile(join(f.root, path), original.replace("0.2", "0.1"));
  await git(f.root, ["add", path]);
  await git(f.root, ["commit", "--quiet", "-m", "wrong measured evidence"]);
  await writeFile(join(f.root, path), original);
  await expect(f.validate(f.result([1], 0.2, 2), false)).rejects.toThrow(
    "Committed " + path + " differs from its recorded measurement",
  );
  await git(f.root, ["add", path]);
  await git(f.root, [
    "add",
    experimentRelativePath(f.worker) + "/run-1/execution.log",
  ]);
  await git(f.root, ["commit", "--quiet", "-m", "preserve measured evidence"]);
  await expect(
    f.validate(f.result([1], 0.2, 2), false),
  ).resolves.toHaveProperty("primary.loss", 0.2);
});

it("preserves successful run logs in Git, including empty logs and earlier versions", async () => {
  const f = await fixture();
  const first = await f.run(0.2);
  await writeFile(join(first.output_directory, "execution.log"), "");
  await expect(f.validate(f.result([1], 0.2, 2))).resolves.toHaveProperty(
    "selected_runs",
    [1],
  );
  // Keep prior results in history, then measure another implementation.
  await writeFile(join(f.root, "model.txt"), "revised");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "-qm", "revised implementation"]);
  const second = await f.run(0.3);
  const log = join(second.output_directory, "execution.log");
  const original = await readFile(log, "utf8");
  await rm(log);
  await expect(f.validate(f.result([2], 0.3, 3))).rejects.toThrow(
    "run-2/execution.log before complete_worker()",
  );
  await writeFile(log, original);
  await expect(f.validate(f.result([2], 0.3, 3))).resolves.toHaveProperty(
    "selected_runs",
    [2],
  );
  // A completed older run's missing log is checked independently of selected_runs.
  await git(f.root, [
    "rm",
    experimentRelativePath(f.worker) + "/run-1/execution.log",
  ]);
  await git(f.root, ["commit", "-qm", "remove old log"]);
  // Use this HEAD as the next measured commit, so the earlier log deletion is
  // not rejected first by the final evidence-only diff check.
  await f.run(0.4);
  await expect(f.validate(f.result([3], 0.4, 4))).rejects.toThrow(
    "run-1/execution.log before complete_worker()",
  );
});
it("excludes earlier implementations, including measurements before a committed change and revert", async () => {
  const f = await fixture();
  await f.run(0.1);
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "-qm", "preserve prior run before revising"]);
  await writeFile(join(f.root, "model.txt"), "changed");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "--quiet", "-m", "change"]);
  await writeFile(join(f.root, "model.txt"), "initial");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "--quiet", "-m", "restore"]);
  await f.run(0.4);
  await expect(f.validate(f.result([1, 2], 0.25, 2.5))).rejects.toThrow(
    "selected_runs",
  );
  await expect(f.validate(f.result([2], 0.4, 4))).resolves.toHaveProperty(
    "primary.loss",
    0.4,
  );
});
it("does not mix measurements from different commit IDs even after an evidence-only commit", async () => {
  const f = await fixture();
  await f.run(-0.2);
  await writeFile(
    join(f.root, experimentRelativePath(f.worker), "report.md"),
    "interim evidence",
  );
  await git(f.root, ["add", experimentRelativePath(f.worker)]);
  await git(f.root, ["commit", "--quiet", "-m", "records"]);
  await f.run(0.2);
  await expect(f.validate(f.result([1, 2], 0, 0))).rejects.toThrow(
    "selected_runs",
  );
  await expect(f.validate(f.result([2], 0.2, 2))).resolves.toHaveProperty(
    "primary.loss",
    0.2,
  );
});
it("can complete new measurements after the measured branch history was rewritten", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "model.txt"), "changed implementation");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "--quiet", "-m", "implementation"]);
  const first = await f.run(0.1);
  await git(f.root, ["reset", "--soft", first.candidate_commit]);
  await git(f.root, [
    "commit",
    "--amend",
    "--quiet",
    "-m",
    "amended with evidence",
  ]);
  await expect(f.validate(f.result([1], 0.1, 1))).rejects.toThrow(
    "No successful runs of the final implementation on the current branch history",
  );
  await f.run(0.4);
  await expect(f.validate(f.result([2], 0.4, 4))).resolves.toHaveProperty(
    "primary.loss",
    0.4,
  );
});
it("requires a real successful measurement and finite, declared primary values", async () => {
  const f = await fixture();
  await f.run(1, "failed");
  await expect(f.validate(f.result([], 0, 0))).rejects.toThrow("selected_runs");
  await f.run(0.2);
  await expect(f.validate(f.result([2], Infinity, 2))).rejects.toThrow(
    "/primary/loss",
  );
  await expect(
    f.validate(f.result([2], 0.2, 2).replace('"loss"', '"other"')),
  ).rejects.toThrow("must have required properties loss");
});
it("requires committed source and rejects hidden index flags", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "model.txt"), "new implementation");
  await writeFile(join(f.root, "new.txt"), "new source");
  await expect(validateCandidate(f.worker)).rejects.toThrow(
    "Commit implementation",
  );
  await git(f.root, ["add", "model.txt", "new.txt"]);
  await git(f.root, ["commit", "--quiet", "-m", "reviewed code"]);
  expect((await validateCandidate(f.worker)).commit).not.toBe(
    f.candidate.commit,
  );
  await git(f.root, ["update-index", "--assume-unchanged", "model.txt"]);
  await writeFile(join(f.root, "model.txt"), "hidden modification");
  await expect(validateCandidate(f.worker)).rejects.toThrow(
    "assume-unchanged/skip-worktree",
  );
});

it("treats a script inside the result directory as implementation, not evidence", async () => {
  const f = await fixture();
  await f.run(0.1);
  await writeFile(
    join(f.worker.experiment_path, "evaluate.py"),
    "print('changed evaluator')\n",
  );
  await expect(validateCandidate(f.worker)).rejects.toThrow(
    "Commit implementation",
  );
  await git(f.root, ["add", "."]);
  await git(f.root, ["commit", "--quiet", "-m", "change evaluator"]);
  await expect(f.validate(f.result([1], 0.1, 1))).rejects.toThrow(
    "No successful runs",
  );
});

it("never falls back to old successful measurements when the final version only failed", async () => {
  const f = await fixture();
  await f.run(0.1);
  await writeFile(join(f.root, "model.txt"), "last version");
  await git(f.root, ["add", "model.txt"]);
  await git(f.root, ["commit", "--quiet", "-m", "last version"]);
  await f.run(0, "failed");
  await expect(f.validate(f.result([1], 0.1, 1))).rejects.toThrow(
    "No successful runs",
  );
});

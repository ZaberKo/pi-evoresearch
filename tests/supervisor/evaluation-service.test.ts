import { selectResultRuns } from "../../src/evaluation/run-selection.js";
import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { it, expect, vi } from "vitest";
import { mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { deferred } from "../support/supervisor.js";
import { finishResearchRun } from "../../src/supervisor/recovery.js";
import { supervisorRunKey } from "../../src/supervisor/run-record.js";
import { head } from "../../src/git.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { git } from "../support/git.js";
import {
  useServiceFixture,
  passReview,
  measuredRun,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
) {
  await passReview(
    f,
    "execution-review-" + f.db.reviews(f.s.research_id).length,
  );
  const result = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  const e = result.result;
  f.service.evaluationProcess(
    e.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(e.output_directory, { recursive: true });
  await writeFile(e.log_path, "");
  await writeFile(
    join(e.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: ["stable", true] },
    }),
  );
  const finished = await f.service.finishEvaluation(
    e.evaluation_id,
    0,
    null,
    "finish-1",
  );
  return finished.result;
}

it("fails a run whose evaluator wrote outside the allocated run directory and names the expected one", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const e = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js --output-dir evo-x/run-7",
      "misdirected-execution",
    )
  ).result;
  f.service.evaluationProcess(e.evaluation_id, 999999999, "test-exited");
  await mkdir(e.output_directory, { recursive: true });
  await f.service.finishEvaluation(
    e.evaluation_id,
    0,
    null,
    "finish-misdirected",
  );
  const saved = f.db.evaluation(f.s.research_id, e.evaluation_id);
  expect(saved.status).toBe("failed");
  expect(saved.error).toContain(
    "metrics.json not found in " + join(experimentRelativePath(f.w), "run-1"),
  );
  expect(saved.error).toContain("output-directory argument");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
});

it("keeps one Worker active across repeated runs and allocates unpadded run numbers", async () => {
  const f = await serviceFixture();
  const first = await successfulExecution(f);
  expect(first.output_directory).toBe(
    join(f.w.worktree_path, experimentRelativePath(f.w), "run-1"),
  );
  const firstMetrics = await readFile(
    join(first.output_directory, "metrics.json"),
    "utf8",
  );
  const second = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "second-execution",
    )
  ).result;
  expect(second.run_number).toBe(2);
  expect(second.output_directory).toBe(
    join(f.w.worktree_path, experimentRelativePath(f.w), "run-2"),
  );
  expect(
    (
      await f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "second-execution",
      )
    ).result.evaluation_id,
  ).toBe(second.evaluation_id);
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "overlapping-execution",
    ),
  ).rejects.toThrow("already has an execution");
  f.service.evaluationProcess(
    second.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(second.output_directory);
  await writeFile(second.log_path, "failed attempt\n");
  await f.service.finishEvaluation(
    second.evaluation_id,
    1,
    "failed attempt",
    "finish-second",
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  const third = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "third-execution",
    )
  ).result;
  expect(third.run_number).toBe(3);
  expect(
    await readFile(join(first.output_directory, "metrics.json"), "utf8"),
  ).toBe(firstMetrics);
});

it("continues from run-99 to run-100 without renumbering existing evidence", async () => {
  const f = await serviceFixture();
  const first = await successfulExecution(f);
  f.db.mutate(f.s.research_id, "historical-run-fixture", (m) => {
    f.db.saveEvaluation(m, {
      ...first,
      evaluation_id: "historical-99",
      run_number: 99,
      status: "failed",
      metrics: null,
      output_commit: null,
      output_directory: join(
        f.w.worktree_path,
        experimentRelativePath(f.w),
        "run-99",
      ),
    });
  });
  const next = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "hundredth-execution",
    )
  ).result;
  expect(next.run_number).toBe(100);
  expect(next.output_directory).toBe(
    join(f.w.worktree_path, experimentRelativePath(f.w), "run-100"),
  );
});

it.each(["failed", "api_error"] as const)(
  "records late execution evidence without overriding Worker state %s",
  async (status) => {
    const f = await serviceFixture();
    await passReview(f);
    const { result: e } = await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "late-run",
    );
    f.service.evaluationProcess(
      e.evaluation_id,
      999999999,
      "exited-test-process",
    );
    patchWorker(f.service, f.w.worker_id, {
      status,
      last_error: {
        source: "worker",
        operation: "run",
        occurred_at: new Date().toISOString(),
        message: "Runner failed",
      },
    });
    await f.service.finishEvaluation(
      e.evaluation_id,
      1,
      "experiment ended",
      "late-finish",
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(status);
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "failed",
    );
  },
);

it("never rewrites a final execution, and a failed callback cannot reopen a completed Worker", async () => {
  const f = await serviceFixture();
  const e = await successfulExecution(f);
  await expect(
    f.service.finishEvaluation(
      e.evaluation_id,
      1,
      "late callback",
      "different-finish",
    ),
  ).rejects.toThrow("already final");
  expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
    "succeeded",
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  expect(
    (await f.service.finishEvaluation(e.evaluation_id, 0, null, "finish-1"))
      .duplicate,
  ).toBe(true);
  await expect(
    f.service.finishEvaluation(e.evaluation_id, 1, "changed retry", "finish-1"),
  ).rejects.toThrow("different arguments");
});

it("treats an explicit execution error as failure even with exit zero and valid metrics", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const { result: e } = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  f.service.evaluationProcess(
    e.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(e.output_directory, { recursive: true });
  await writeFile(
    join(e.output_directory, "metrics.json"),
    '{"primary":{"loss":0},"auxiliary":{}}',
  );
  const finished = await f.service.finishEvaluation(
    e.evaluation_id,
    0,
    "resource monitor failure",
    "finish-1",
  );
  expect(finished.result.status).toBe("failed");
  expect(finished.result.metrics).toBeNull();
});

it("retains the original execution error when process termination cannot be verified", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const { result: e } = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  f.service.evaluationProcess(e.evaluation_id, 999999999, "fixture");
  const service = new ResearchService(f.db, f.s.research_id, {
    inspectProcess: async () => "unknown",
  });
  const unresolved = await service.finishEvaluation(
    e.evaluation_id,
    null,
    "Execution log write failed",
    "finish-1",
  );
  expect(unresolved.result.status).toBe("unknown");
  expect(unresolved.result.error).toBe(
    "Execution log write failed\nCannot confirm execution process exit; execution remains unresolved",
  );
  const repeated = await service.finishEvaluation(
    e.evaluation_id,
    null,
    null,
    "finish-2",
  );
  expect(repeated.result.error).toBe(unresolved.result.error);
  await service.reconcileExecutions();
  expect(f.db.evaluation(f.s.research_id, e.evaluation_id).error).toBe(
    unresolved.result.error,
  );
});

it.each([
  { state: "exited", exitCode: 0, error: null },
  { state: "exited", exitCode: 1, error: "Late provider callback" },
  { state: "unknown", exitCode: null, error: "Late provider callback" },
] as const)(
  "rejects a delayed $state execution outcome (exit $exitCode) after shutdown without changing closed history",
  async ({ state, exitCode, error }) => {
    const f = await serviceFixture();
    await passReview(f);
    const { result: evaluation } = await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "run-1",
    );
    f.service.evaluationProcess(evaluation.evaluation_id, 999999999, "fixture");
    if (exitCode === 0) {
      await mkdir(evaluation.output_directory, { recursive: true });
      await writeFile(
        join(evaluation.output_directory, "metrics.json"),
        '{"primary":{"loss":0},"auxiliary":{}}',
      );
    }
    f.db.mutate(f.s.research_id, "owner_fixture", (m) => {
      m.research.supervisor_instance_id = "original";
    });
    f.db.setMetadata(supervisorRunKey(f.s.research_id, "original"), {
      started_at: new Date().toISOString(),
    });
    const entered = deferred<void>();
    const release = deferred<typeof state>();
    const service = new ResearchService(f.db, f.s.research_id, {
      inspectProcess: async () => {
        entered.resolve();
        return release.promise;
      },
    });
    const finishing = service.finishEvaluation(
      evaluation.evaluation_id,
      exitCode,
      error,
      "delayed-finish",
    );
    await entered.promise;
    await finishResearchRun(f.db, f.s.research_id, "original", "user_stop");
    const closed = f.db.snapshot(f.s.research_id);
    expect(closed.evaluations[0]?.status).toBe("unknown");
    expect(closed.evaluations[0]?.finished_at).toBeNull();
    release.resolve(state);
    await expect(finishing).rejects.toThrow("stopped and is read-only");
    expect(f.db.snapshot(f.s.research_id)).toEqual(closed);
    expect(
      f.db.replay(f.s.research_id, "evaluation_finished", "delayed-finish"),
    ).toBeUndefined();
  },
);

it("rejects an old instance's delayed execution outcome after an explicit reload", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const { result: evaluation } = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  f.service.evaluationProcess(evaluation.evaluation_id, 999999999, "fixture");
  f.db.mutate(f.s.research_id, "owner_fixture", (m) => {
    m.research.supervisor_instance_id = "original";
  });
  f.db.setMetadata(supervisorRunKey(f.s.research_id, "original"), {
    started_at: new Date().toISOString(),
  });
  const entered = deferred<void>();
  const release = deferred<"exited">();
  const service = new ResearchService(f.db, f.s.research_id, {
    inspectProcess: async () => {
      entered.resolve();
      return release.promise;
    },
  });
  const finishing = service.finishEvaluation(
    evaluation.evaluation_id,
    1,
    "Old callback",
    "delayed-finish",
  );
  await entered.promise;
  await finishResearchRun(f.db, f.s.research_id, "original", "user_stop");
  f.db.mutate(f.s.research_id, "reload_fixture", (m) => {
    m.research.status = "running";
    m.research.supervisor_instance_id = "replacement";
    m.research.researcher_status = "starting";
  });
  const reloaded = f.db.snapshot(f.s.research_id);
  release.resolve("exited");
  await expect(finishing).rejects.toThrow("Research instance changed");
  expect(f.db.snapshot(f.s.research_id)).toEqual(reloaded);
});

it("preserves execution diagnostics while reconciling an exited process", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const { result: e } = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  f.service.evaluationProcess(e.evaluation_id, 999999999, "fixture");
  f.db.mutate(f.s.research_id, "execution_error", (m) => {
    const current = f.db.evaluation(f.s.research_id, e.evaluation_id);
    f.db.saveEvaluation(m, {
      ...current,
      error: "Command relay disconnected",
    });
  });
  const service = new ResearchService(f.db, f.s.research_id, {
    inspectProcess: async () => "exited",
  });
  await service.reconcileExecutions();
  const reconciled = f.db.evaluation(f.s.research_id, e.evaluation_id);
  expect(reconciled.status).toBe("unknown");
  expect(reconciled.error).toBe(
    "Command relay disconnected\nExecution process has exited; verify durable outcome evidence before accepting a result",
  );
  const seq = f.db.getResearch(f.s.research_id).state_version;
  await service.reconcileExecutions();
  expect(f.db.evaluation(f.s.research_id, e.evaluation_id)).toEqual(reconciled);
  expect(f.db.getResearch(f.s.research_id).state_version).toBe(seq);
});

it("rejects invented run directories and protects automatically archived outputs", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "first-version");

  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// revised implementation\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "revise implementation");
  await passReview(f, "revision-review");
  expect(first.output_commit).toBeTruthy();
  await writeFile(join(first.output_directory, "checkpoint.pt"), "tampered");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "old-dirty"),
  ).rejects.toThrow("checkpoint.pt");
  git(
    f.w.worktree_path,
    "restore",
    experimentRelativePath(f.w) + "/run-1/checkpoint.pt",
  );
  const invented = join(f.w.experiment_path, "run-999");
  await mkdir(invented);
  await writeFile(join(invented, "metrics.json"), "{}");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "fake-run"),
  ).rejects.toThrow("run-999/metrics.json");
  await rm(invented, { recursive: true });
  await measuredRun(f, "second-version");
  await writeFile(
    join(first.output_directory, "checkpoint.pt"),
    "committed tamper",
  );
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "tamper with old evidence");
  await expect(f.service.validateWorker(f.w.worker_id)).rejects.toThrow(
    "Saved run files changed",
  );
});

it.each([0, 1, null])(
  "rejects source edits at experiment finish (exit %s) and lists every unexpected file",
  async (exitCode) => {
    const f = await serviceFixture();
    await passReview(f);
    const run = (
      await f.service.beginEvaluation(f.w.worker_id, "evaluate", "changed-run")
    ).result;
    f.service.evaluationProcess(
      run.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(run.output_directory);
    await writeFile(
      join(run.output_directory, "metrics.json"),
      JSON.stringify({
        primary: { loss: 1 },
        auxiliary: { observation: "measured" },
      }),
    );
    await writeFile(
      join(run.output_directory, "checkpoint.pt"),
      "legitimate output",
    );
    await writeFile(
      join(f.w.worktree_path, "src/model.js"),
      "changed during execution",
    );
    await writeFile(
      join(f.w.worktree_path, "unexpected.txt"),
      "another outside file",
    );
    const finished = await f.service.finishEvaluation(
      run.evaluation_id,
      exitCode,
      exitCode === 0 ? null : "Original execution failure",
      "changed-run-finished",
    );
    expect(finished.result.status).toBe("failed");
    if (exitCode !== 0)
      expect(finished.result.error).toContain("Original execution failure");
    expect(finished.result.error).toContain("src/model.js");
    expect(finished.result.error).toContain("unexpected.txt");
    expect(finished.result.error).toContain(
      "Unexpected changes outside the allocated run directory",
    );
    expect(finished.result.error).not.toContain("<raw_error>");
    expect(finished.result.error).not.toContain(run.code_commit);
    expect(finished.result.error).not.toContain(run.output_directory);
    expect(finished.result.error).not.toContain(run.log_path);
    expect(finished.result.error).toContain(
      "No files were committed automatically",
    );
    expect(finished.result.error).toContain(
      "permanently excluded from aggregation",
    );
    expect(finished.result.error).toContain("request_review()");
    expect(finished.result.error).toContain("next allocated run directory");
    expect(finished.result.error).not.toContain("checkpoint.pt");
    expect(finished.result.output_commit).toBeNull();
    expect(finished.result.archive_error).toBeNull();
    expect(await head(f.w.worktree_path)).toBe(run.code_commit);
    expect(
      await readFile(join(run.output_directory, "checkpoint.pt"), "utf8"),
    ).toBe("legitimate output");
    expect(
      await readFile(join(f.w.worktree_path, "src/model.js"), "utf8"),
    ).toBe("changed during execution");
    await expect(
      f.service.beginEvaluation(f.w.worker_id, "evaluate", "still-dirty"),
    ).rejects.toThrow("Keep the worktree clean");
    git(f.w.worktree_path, "add", ".");
    git(f.w.worktree_path, "commit", "-qm", "repair and save failed run");
    const manualCommit = await head(f.w.worktree_path);
    await expect(
      f.service.beginEvaluation(
        f.w.worker_id,
        "evaluate",
        "manual-needs-review",
      ),
    ).rejects.toThrow("require approval");
    const recorded = f.db.evaluation(f.s.research_id, run.evaluation_id);
    expect(recorded.output_commit).toBeNull();
    expect(recorded.status).toBe("failed");
    await passReview(f, "manual-repair-approved");
    const next = await measuredRun(f, "after-manual-repair");
    expect(next.run_number).toBe(2);
    expect(next.code_commit).toBe(manualCommit);
    git(f.w.worktree_path, "reset", "--hard", run.code_commit);
    const restored = await measuredRun(f, "reset-original");
    expect(restored.run_number).toBe(3);
    expect(restored.code_commit).toBe(run.code_commit);
    expect(
      git(
        f.w.worktree_path,
        "show",
        manualCommit +
          ":" +
          experimentRelativePath(f.w) +
          "/run-1/checkpoint.pt",
      ),
    ).toBe("legitimate output");
  },
);

it("keeps startup failure output uncommitted and continues with the next run number", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "missing-command",
      "startup-owned",
    )
  ).result;
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "Unable to start evaluator\n");
  const finished = await f.service.finishEvaluation(
    run.evaluation_id,
    null,
    "spawn failed",
    "startup-owned-finished",
    { never_started: true },
  );
  expect(finished.result).toMatchObject({
    status: "failed",
    metrics: null,
    archive_error: null,
    output_commit: null,
  });
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  expect(await readFile(run.log_path, "utf8")).toBe(
    "Unable to start evaluator\n",
  );
  // The Worker can discard a failed attempt's files and retry the approved code.
  await rm(run.output_directory, { recursive: true });
  const next = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "after-startup-failure",
    )
  ).result;
  expect(next.run_number).toBe(2);
  expect(next.code_commit).toBe(run.code_commit);
});

it("does not archive or alter a pre-existing directory when startup never owned it", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "startup-collision",
    )
  ).result;
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "pre-existing unrelated contents\n");
  const finished = await f.service.finishEvaluation(
    run.evaluation_id,
    null,
    "output directory already exists",
    "startup-collision-finished",
    { never_started: true },
  );
  expect(finished.result).toMatchObject({
    status: "failed",
    output_commit: null,
    archive_error: null,
  });
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  expect(await readFile(run.log_path, "utf8")).toBe(
    "pre-existing unrelated contents\n",
  );
});

it("rejects an output record that includes implementation changes despite having the expected parent", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = await measuredRun(f, "before-invalid-archive");
  git(f.w.worktree_path, "reset", "--soft", run.code_commit);
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "unreviewed source\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "invalid output record");
  const badCommit = await head(f.w.worktree_path);
  f.db.mutate(f.s.research_id, "test_invalid_archive", (m) => {
    f.db.saveEvaluation(m, { ...run, output_commit: badCommit });
  });
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "invalid-inheritance"),
  ).rejects.toThrow("outside its run directory");
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toHaveLength(1);
});

it("does not allocate a run if HEAD moves during admission checks", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const validate = f.service.validateWorker.bind(f.service);
  vi.spyOn(f.service, "validateWorker").mockImplementationOnce(
    async (...args) => {
      const checked = await validate(...args);
      git(
        f.w.worktree_path,
        "commit",
        "--allow-empty",
        "-qm",
        "concurrent HEAD movement",
      );
      return checked;
    },
  );
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "moved-head"),
  ).rejects.toThrow("HEAD changed during experiment admission");
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toHaveLength(0);
});

it.each([
  { name: "script failure", exit: 1, error: "Shell failed", metrics: true },
  { name: "cancellation", exit: null, error: "Cancelled", metrics: true },
  { name: "invalid metrics", exit: 0, error: null, metrics: false },
  {
    name: "reported failure with exit zero",
    exit: 0,
    error: "Log failed",
    metrics: true,
  },
])(
  "saves $name outputs without accepting the measurement",
  async ({ exit, error, metrics }) => {
    const f = await serviceFixture();
    await passReview(f);
    const run = (
      await f.service.beginEvaluation(f.w.worker_id, "evaluate", "failed-run")
    ).result;
    f.service.evaluationProcess(
      run.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(run.output_directory);
    await writeFile(run.log_path, "diagnostic output\n");
    await writeFile(
      join(run.output_directory, "metrics.json"),
      metrics
        ? JSON.stringify({
            primary: { loss: 1 },
            auxiliary: { observation: "measured" },
          })
        : "invalid json",
    );
    git(f.w.worktree_path, "add", "-f", run.output_directory);
    const finished = (
      await f.service.finishEvaluation(
        run.evaluation_id,
        exit,
        error,
        "failed-finish",
      )
    ).result;
    expect(finished).toMatchObject({
      status: "failed",
      output_commit: expect.any(String),
      archive_error: null,
    });
    expect(await head(f.w.worktree_path)).toBe(finished.output_commit);
    expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
    expect(await readFile(run.log_path, "utf8")).toBe("diagnostic output\n");
    await f.service.validateWorker(f.w.worker_id);
    const next = await measuredRun(f, "retry-after-failure");
    expect(next.run_number).toBe(2);
    expect(git(f.w.worktree_path, "rev-parse", next.output_commit! + "^")).toBe(
      finished.output_commit,
    );
    expect(
      f.db.evaluation(f.s.research_id, run.evaluation_id).output_commit,
    ).toBe(finished.output_commit);
  },
);

it("does not accept or archive a run after losing its live execution context", async () => {
  const f = await serviceFixture();
  await passReview(f, "interrupted-approval");
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "interrupted-launch",
    )
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "unconfirmed finished output\n");
  const before = await head(f.w.worktree_path);
  const replacement = new ResearchService(f.db, f.s.research_id, {
    inspectProcess: async () => "exited",
  });
  const finished = (
    await replacement.finishEvaluation(
      run.evaluation_id,
      0,
      null,
      "interrupted-finish",
    )
  ).result;
  expect(finished.status).toBe("failed");
  expect(finished.output_commit).toBeNull();
  expect(finished.metrics).toBeNull();
  expect(finished.error).toContain(
    "original execution context is no longer available",
  );
  expect(finished.error).not.toContain("Remove only");
  expect(await head(f.w.worktree_path)).toBe(before);
  expect(await readFile(run.log_path, "utf8")).toBe(
    "unconfirmed finished output\n",
  );
});

it("allows retry after startup created an empty directory but could not open its log", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(f.w.worker_id, "evaluate", "empty-startup")
  ).result;
  await mkdir(run.output_directory);
  const finished = await f.service.finishEvaluation(
    run.evaluation_id,
    null,
    "could not open execution log",
    "empty-startup-finished",
    { never_started: true },
  );
  expect(finished.result).toMatchObject({
    status: "failed",
    output_commit: null,
    archive_error: null,
  });
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  const next = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "after-empty-startup",
    )
  ).result;
  expect(next.run_number).toBe(2);
});

it("keeps Git diagnostics separate from worktree repair instructions", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(f.w.worker_id, "evaluate", "git-failure")
  ).result;
  f.service.evaluationProcess(run.evaluation_id, 999999999, "test-exited");
  vi.stubEnv("GIT_DIR", join(f.w.worktree_path, "missing-git-dir"));
  try {
    const { result } = await f.service.finishEvaluation(
      run.evaluation_id,
      0,
      null,
      "git-finished",
    );
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(
      /^<raw_error>\nCommand failed: git rev-parse HEAD[^]*\n<\/raw_error>\nNo files were committed automatically/,
    );
    expect(result.output_commit).toBeNull();
    expect(result.error).not.toContain("Remove only");
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["branch", "commit", "hidden flag"])(
  "does not recommend cleanup when the %s changed during execution",
  async (change) => {
    const f = await serviceFixture();
    await passReview(f);
    const run = (
      await f.service.beginEvaluation(f.w.worker_id, "evaluate", "changed")
    ).result;
    f.service.evaluationProcess(run.evaluation_id, 999999999, "test-exited");
    const cwd = f.w.worktree_path;
    if (change === "branch") git(cwd, "switch", "--detach", "--quiet");
    if (change === "commit")
      git(cwd, "commit", "--allow-empty", "-qm", "unexpected");
    if (change === "hidden flag")
      git(cwd, "update-index", "--assume-unchanged", "src/model.js");
    await writeFile(join(cwd, "unexpected.txt"), "do not remove");
    const { result } = await f.service.finishEvaluation(
      run.evaluation_id,
      0,
      null,
      "changed-finish",
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Preserve the files");
    expect(result.error).not.toContain("Remove only");
    expect(result.error).not.toContain("No new review");
    expect(await readFile(join(cwd, "unexpected.txt"), "utf8")).toBe(
      "do not remove",
    );
  },
);

it("recovers from an incorrect output path without losing prior measurements or requiring a new review", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "original");
  const id = f.w.worker_id;
  const run = (await f.service.beginEvaluation(id, "wrong output", "wrong"))
    .result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "failed");
  // The same command also overwrote and staged a file from a saved run.
  await writeFile(first.log_path, "misdirected output");
  git(f.w.worktree_path, "add", "--", first.log_path);
  const wrong = join(f.w.experiment_path, "run-3");
  await mkdir(wrong);
  await writeFile(join(wrong, "metrics.json"), "{}");
  const failed = (
    await f.service.finishEvaluation(
      run.evaluation_id,
      0,
      null,
      "wrong-finished",
    )
  ).result;
  expect(failed.error).toContain("execution.log in run-2");
  expect(failed.error).toContain("Restore tracked files");
  expect(failed.error).toContain("even just to keep failed outputs");
  expect(failed.error).toContain("No new review is needed");
  expect(failed.error).toContain("run-1/execution.log");
  expect(await readFile(first.log_path, "utf8")).toBe("misdirected output");
  git(
    f.w.worktree_path,
    "restore",
    "--staged",
    "--worktree",
    "--",
    first.log_path,
  );
  expect(await readFile(first.log_path, "utf8")).toBe("finished\n");
  await rm(wrong, { recursive: true });
  await expect(f.service.validateWorker(id)).rejects.toThrow(
    "run-2/execution.log",
  );
  await rm(run.output_directory, { recursive: true });
  expect(await head(f.w.worktree_path)).toEqual(first.output_commit);
  const retry = await measuredRun(f, "corrected");
  expect(retry.run_number).toBe(3);
  expect(retry.code_commit).toBe(first.code_commit);
  const { selected } = await selectResultRuns(
    f.w,
    retry.output_commit!,
    f.db.evaluations(f.s.research_id),
    f.db.reviews(f.s.research_id),
  );
  expect(selected.map((r) => r.run_number)).toEqual([1, 3]);
});

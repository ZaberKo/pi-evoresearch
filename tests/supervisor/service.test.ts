import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchTask } from "../../src/task/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { researchSpecFixture } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { readMetrics } from "../../src/evaluation/metrics.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  readdir,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research } from "../../src/protocol/index.js";
import { deferred } from "../support/supervisor.js";
import { finishResearchRun } from "../../src/supervisor/recovery.js";
import { supervisorRunKey } from "../../src/supervisor/run-record.js";
const roots: string[] = [];
const stores: Store[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig(),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import { createWorktree, head, readCommittedText } from "../../src/git.js";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function repository() {
  const root = await directory(),
    repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
  await writeFile(join(repo, "src/protected.ts"), "// protected\n");
  await writeFile(join(repo, ".gitignore"), "src/ignored.js\n.evoresearch/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "seed");
  return { root, repo, commit: git(repo, "rev-parse", "HEAD") };
}
import { ResearchService, type Actor } from "../../src/supervisor/service.js";
it.each([null, "user", "researcher_error"] as const)(
  "keeps stopped research read-only with pause reason %s",
  async (reason) => {
    const root = await directory();
    const db = database(root);
    const s = research(root);
    s.pause_reason = reason;
    s.status = "stopped";
    s.researcher_status = "stopped";
    s.limits.max_walltime = 0;
    db.createResearch(s);
    await mkdir(s.directory, { recursive: true });
    const service = new ResearchService(db, s.research_id);
    const actor: Actor = {
      role: "researcher",
      token: db.issueToken(s.research_id, "researcher"),
    };
    const before = db.getResearch(s.research_id);
    expect(() => service.pause()).toThrow("stopped and is read-only");
    expect(() => service.resume()).toThrow("stopped and is read-only");
    expect(() => service.message("continue", "queue", "late-message")).toThrow(
      "stopped and is read-only",
    );
    await expect(
      service.launch(
        null,
        "Investigate",
        "Proposal",
        null,
        "late-launch",
        actor,
      ),
    ).rejects.toThrow("stopped and is read-only");
    await expect(
      service.refresh("Continue researching", "late-refresh", actor),
    ).rejects.toThrow("stopped and is read-only");
    expect(db.getResearch(s.research_id)).toEqual(before);
    expect(db.messages(s.research_id)).toEqual([]);
    expect(db.workers(s.research_id)).toEqual([]);
    expect(await readdir(s.directory)).toEqual([]);
  },
);

async function serviceFixture(maxProposals: number | null = null) {
  const { root, repo, commit } = await repository();
  const db = database(root),
    s = research(repo, "abcdefghijkl", commit);
  s.limits.max_proposals = maxProposals;
  db.createResearch(s);
  await mkdir(s.directory, { recursive: true });
  const assignment = "# Improve\n\n## Proposal\nImplement the proposal";
  const service = new ResearchService(db, s.research_id);
  const actor: Actor = {
    role: "researcher",

    token: db.issueToken(s.research_id, "researcher"),
  };
  const source = null;
  const accepted = await service.launch(
    null,
    assignment,
    "Explore the assigned research direction",
    source,
    "launch-1",
    actor,
  );
  expect(accepted.result).not.toHaveProperty("runner_token");
  expect(JSON.stringify(db.events(s.research_id, 0))).not.toContain(
    "runner_token",
  );
  const w = db.worker(s.research_id, accepted.result.worker_id);
  await createWorktree(researchTask(s), w);
  await mkdir(join(w.worktree_path, experimentRelativePath(w)));
  await writeFile(
    join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
    w.assignment.content,
  );
  git(w.worktree_path, "add", experimentRelativePath(w) + "/assignment.md");
  git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
  service.markWorkerStarted(w.worker_id);
  return { root, repo, db, s, service, actor, w, source, assignment };
}
it("starts only queued Workers without exposing arbitrary field updates", async () => {
  const f = await serviceFixture();
  const accepted = await f.service.launch(
    null,
    "Investigate a second direction",
    "Second proposal",
    null,
    "launch-second",
    f.actor,
  );
  const workerId = accepted.result.worker_id;
  const before = f.db.worker(f.s.research_id, workerId);
  const started = f.service.markWorkerStarted(workerId);
  expect(started.result).toEqual({ ...before, status: "running" });
  expect(f.db.worker(f.s.research_id, workerId)).toEqual(started.result);
  for (const status of [
    "running",
    "reviewing",
    "failed",
    "completed",
  ] as const) {
    patchWorker(f.service, workerId, { status });
    const recorded = f.db.worker(f.s.research_id, workerId);
    expect(() => f.service.markWorkerStarted(workerId)).toThrow(
      "Only a queued Worker can be started",
    );
    expect(f.db.worker(f.s.research_id, workerId)).toEqual(recorded);
  }
});
it("records an abandonment report without inventing measurements and preserves completion on a late stop", async () => {
  const f = await serviceFixture(1);
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  const report =
    '# Findings\nProbe refuted the hypothesis. No formal run. Quoted evidence: "worse".\n';
  await expect(
    f.service.complete(
      f.w.worker_id,
      report,
      session,
      "missing-result",
      "completed",
    ),
  ).rejects.toThrow();
  const recorded = await f.service.complete(
    f.w.worker_id,
    report,
    session,
    "abandon",
    "abandoned",
  );
  expect(recorded.result).toMatchObject({
    status: "abandoned",
    result: null,
    result_path: null,
  });
  expect(
    git(
      f.w.worktree_path,
      "show",
      recorded.result.final_commit +
        ":" +
        experimentRelativePath(f.w) +
        "/report.md",
    ),
  ).toBe(report.trim());
  expect(
    (
      await f.service.complete(
        f.w.worker_id,
        report,
        session,
        "abandon",
        "abandoned",
      )
    ).duplicate,
  ).toBe(true);
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Changed reason",
      session,
      "abandon",
      "abandoned",
    ),
  ).rejects.toThrow();
  f.service.requestWorkerStop(f.w.worker_id, "No longer needed", "late-stop");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toEqual([]);
  f.service.closeWorker(f.w.worker_id, session, "close");
  f.service.closeWorker(f.w.worker_id, session, "close");
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "abandoned",
    result: null,
  });
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toMatchObject([{ kind: "worker_abandoned", mode: "queue" }]);
  await expect(
    f.service.launch(
      f.w.worker_id,
      "Reuse",
      "Reuse abandoned",
      null,
      "invalid-parent",
      f.actor,
    ),
  ).rejects.toThrow();
});

it("keeps cancellation active until confirmed, with one notification and no replacement by a late failure", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const reviews = f.db.reviews(f.s.research_id);
  const candidate = await f.service.validateWorker(f.w.worker_id);
  // Cancellation can overtake Git validation that began before the request.
  const lateExecution = expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "late-execution"),
  ).rejects.toThrow("Worker no longer active");
  f.service.requestWorkerStop(
    f.w.worker_id,
    "Sibling evidence refutes this direction",
    "cancel",
  );
  await lateExecution;
  expect(() =>
    f.service.startReview(f.w.worker_id, candidate, "late-review", "reviewer"),
  ).toThrow("Worker status is cancelling");
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toEqual(reviews);
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toEqual([]);
  f.service.requestWorkerStop(
    f.w.worker_id,
    "Sibling evidence refutes this direction",
    "cancel",
  );
  f.service.workerProblem(f.w.worker_id, "Aborted", "failed", "worker", "run");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("cancelling");
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Late report",
      session,
      "late",
      "abandoned",
    ),
  ).rejects.toThrow("current status: cancelling");
  f.service.finishWorkerStop(f.w.worker_id);
  f.service.finishWorkerStop(f.w.worker_id);
  const worker = f.db.worker(f.s.research_id, f.w.worker_id);
  expect(worker.status).toBe("cancelled");
  expect(worker.finished_at).not.toBeNull();
  expect(worker.cancellation?.reason).toContain("Sibling evidence");
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toMatchObject([{ kind: "worker_cancelled" }]);
});

it("does not let abandonment discard existing successful run evidence", async () => {
  const f = await serviceFixture();
  const execution = await successfulExecution(f);
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  await rm(execution.log_path);
  git(f.w.worktree_path, "add", "-A");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "missing log");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Not worth continuing",
      session,
      "abandon-missing-log",
      "abandoned",
    ),
  ).rejects.toThrow("execution.log");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
});

it("keeps the full diagnostic locally while limiting failure notification detail", async () => {
  const f = await serviceFixture();
  const diagnostic = "Storage unavailable: " + "detail ".repeat(1000);
  f.service.workerProblem(
    f.w.worker_id,
    diagnostic,
    "failed",
    "supervisor",
    "start_worker",
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).last_error?.message).toBe(
    diagnostic,
  );
  const notice = f.db
    .messages(f.s.research_id)
    .find((m) => m.kind === "worker_problem")!;
  expect(notice.text).toContain("Storage unavailable");
  expect(notice.text).toContain("get_worker");
  expect(notice.text.length).toBeLessThan(2000);
});
it("explains quoted null and unknown parent IDs without regex errors or accepting a proposal", async () => {
  const f = await serviceFixture();
  const launch = (parent: string | null) =>
    f.service.launch(
      parent,
      f.assignment,
      "Explore the proposal",
      null,
      "invalid-parent:" + parent,
      f.actor,
    );
  await expect(launch("null")).rejects.toThrow(
    'pass JSON null without quotes: "parent_worker_id": null',
  );
  for (const parent of ["baseline", "", "not-a-worker", "a01b89cdefgh"]) {
    await expect(launch(parent)).rejects.toThrow("Unknown worker: " + parent);
  }
  await expect(launch(undefined as unknown as null)).rejects.toThrow(
    "parent_worker_id is required",
  );
  expect(f.db.workers(f.s.research_id)).toHaveLength(1);
  expect(f.db.getResearch(f.s.research_id).worker_launches).toBe(1);
});

async function passReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key = "review-1",
) {
  patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.validateWorker(f.w.worker_id);
  return acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,

      decision: "approved",

      feedback: "Faithful",
      session: null,
    },
    key,
  );
}
it("records repeated feedback verbatim without classifying it or closing the Worker", async () => {
  const f = await serviceFixture();
  for (const feedback of ["Fix the implementation", "needs_decision", "pass"]) {
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.validateWorker(f.w.worker_id);
    await acceptReview(
      f,
      f.w.worker_id,
      {
        reviewed_commit: candidate.commit,

        decision: "approved",

        feedback,
        session: null,
      },
      "review-" + feedback,
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.reviews(f.s.research_id, f.w.worker_id).at(-1)?.feedback).toBe(
      feedback,
    );
  }
  expect(f.db.messages(f.s.research_id)).toHaveLength(0);
});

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

describe("research lifecycle", () => {
  it("stores description independently of arbitrary assignment Markdown", async () => {
    const f = await serviceFixture();
    const assignment =
      "No heading is required.\n\n## 任意结构\nThe Worker chooses implementation details.";
    const description = "Investigate reuse of repeated computation";
    await expect(
      f.service.launch(
        null,
        assignment,
        "",
        f.source,
        "empty-description",
        f.actor,
      ),
    ).rejects.toThrow("description");
    const accepted = await f.service.launch(
      null,
      assignment,
      description,
      f.source,
      "explicit-description",
      f.actor,
    );
    const stored = f.db.worker(f.service.researchId, accepted.result.worker_id);
    expect(stored.description).toBe(description);
    expect(stored.assignment.content).toBe(assignment);
  });

  it("repairs a failed run within the same Worker and reviews changed code before retrying", async () => {
    const f = await serviceFixture();
    await passReview(f);
    const failed = (
      await f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "failed-execution",
      )
    ).result;
    f.service.evaluationProcess(
      failed.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(failed.output_directory);
    await writeFile(
      join(failed.output_directory, "metrics.json"),
      '{"primary":{"loss":0},"auxiliary":{}}',
    );
    await f.service.finishEvaluation(
      failed.evaluation_id,
      1,
      "runtime error",
      "failed-finish",
    );
    expect(
      f.db.evaluation(f.s.research_id, failed.evaluation_id),
    ).toMatchObject({
      status: "failed",
      metrics: null,
      output_commit: expect.any(String),
      archive_error: null,
    });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    await writeFile(
      join(f.w.worktree_path, "src/model.js"),
      'console.log("repaired");\n',
    );
    git(f.w.worktree_path, "add", ".");
    git(f.w.worktree_path, "commit", "--quiet", "-m", "repair implementation");
    await passReview(f, "repair-review");
    const retry = (
      await f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "repaired-execution",
      )
    ).result;
    expect(retry.run_number).toBe(2);
    expect(retry.code_commit).not.toBe(failed.code_commit);
    f.service.evaluationProcess(
      retry.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(retry.output_directory);
    await writeFile(retry.log_path, "Recovered run\n");
    await writeFile(
      join(retry.output_directory, "metrics.json"),
      '{"primary":{"loss":0.4},"auxiliary":{"observation":"Recovered after repair"}}',
    );
    await f.service.finishEvaluation(
      retry.evaluation_id,
      0,
      null,
      "repaired-finish",
    );
    await f.service.complete(
      f.w.worker_id,
      "run-1 failed; run-2 succeeded on repaired code.",
      {
        file_path: "/native/worker.jsonl",
        session_id: "native",
        leaf_id: "last",
        last_entry_id: "last",
        branch_hash: "0".repeat(64),
      },
      "recovered-result",
      "completed",
    );
    expect(
      f.db.worker(f.s.research_id, f.w.worker_id).result?.primary.loss,
    ).toBe(0.4);
    expect(
      f.db.worker(f.s.research_id, f.w.worker_id).result!.selected_runs,
    ).toEqual([2]);
    expect(f.db.evaluation(f.s.research_id, failed.evaluation_id).status).toBe(
      "failed",
    );
  });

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

  it("rejects empty feedback and prevents experiments while a review is still running", async () => {
    const f = await serviceFixture();
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.validateWorker(f.w.worker_id);
    await expect(
      acceptReview(
        f,
        f.w.worker_id,
        {
          reviewed_commit: candidate.commit,

          decision: "approved",

          feedback: "  ",
          session: null,
        },
        "invalid-pass",
      ),
    ).rejects.toThrow("empty or invalid feedback");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "reviewing",
    );
    await expect(
      f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "not-reviewed",
      ),
    ).rejects.toThrow();
    const accepted = await f.service.acceptReview(
      f.w.worker_id,
      {
        reviewed_commit: candidate.commit,

        decision: "approved",

        feedback: "Grounded feedback",
        session: null,
      },
      "grounded-pass",
      "invalid-pass",
    );
    // Later session updates must not change the completion receipt's sequence.
    f.db.mutate(f.s.research_id, "review_session_updated", (m) =>
      f.db.saveReview(m, {
        ...f.db.reviews(f.s.research_id)[0]!,
        session: {
          file_path: "/reviewer/session.jsonl",
          session_id: "review-session",
          leaf_id: "last",
          last_entry_id: "last",
          branch_hash: "branch",
        },
      }),
    );
    expect(
      f.db.reviewCompletionReceipt(f.s.research_id, "invalid-pass"),
    ).toEqual({ ...accepted, duplicate: true });
    expect(f.db.reviews(f.s.research_id)).toHaveLength(1);
    expect(f.db.reviews(f.s.research_id)[0]).toMatchObject({
      review_id: "invalid-pass",
      reviewer_id: "reviewer-invalid-pass",
      decision: "approved" as const,
      status: "completed",
      feedback: "Grounded feedback",
    });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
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

  it("allows an already-issued launch tool to finish during a global pause", async () => {
    const f = await serviceFixture();
    f.service.pause("pause-before-launch-finished");
    const accepted = await f.service.launch(
      null,
      f.assignment,
      "Previously requested Worker",
      f.source,
      "launch-during-pause",
      f.actor,
    );
    expect(f.service.research().status).toBe("paused");
    expect(f.db.worker(f.s.research_id, accepted.result.worker_id).status).toBe(
      "queued",
    );
  });

  it("lets the final accepted Worker finish after the proposal budget is reached", async () => {
    const f = await serviceFixture(1);
    expect(f.w.branch).toBe("evo-" + f.w.worker_id);
    expect(git(f.w.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      f.w.branch,
    );
    expect(f.service.research().status).toBe("running");
    const e = await successfulExecution(f);
    const report = experimentRelativePath(f.w) + "/report.md";
    const reportText = "Completed full run; consider a follow-up.";

    const session = {
      file_path: "/native/worker.jsonl",
      session_id: "native",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    };
    await expect(
      f.service.complete(
        f.w.worker_id,
        "  \n",
        session,
        "empty-report",
        "completed",
      ),
    ).rejects.toThrow("report");
    // Rejected attempts above must not have written or committed a report.
    expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
    expect(git(f.w.worktree_path, "log", "--format=%s", "--", report)).toBe("");
    const measuredCommit = git(f.w.worktree_path, "rev-parse", "HEAD");
    const completion = (
      await f.service.complete(
        f.w.worker_id,
        reportText,
        session,
        "complete-1",
        "completed",
      )
    ).result;
    // The runtime generates and commits result + report atop the committed runs.
    expect(completion.final_commit).not.toBe(measuredCommit);
    expect(
      git(f.w.worktree_path, "rev-parse", completion.final_commit + "^"),
    ).toBe(measuredCommit);
    expect(completion).toMatchObject({
      worker_id: f.w.worker_id,
      branch: f.w.branch,
      worktree_path: f.w.worktree_path,
      experiment_path: f.w.experiment_path,
      report_path: report,
      result_path: experimentRelativePath(f.w) + "/result.json",
      result: { ...{ primary: { loss: 0 } }, selected_runs: [1] },
    });
    expect(
      JSON.parse(
        await readFile(join(f.w.experiment_path, "result.json"), "utf8"),
      ),
    ).toEqual(completion.result);
    expect(completion.result?.auxiliary.observation).toEqual([
      ["stable", true],
    ]);
    expect(completion.final_commit).toBe(
      git(f.w.worktree_path, "rev-parse", "HEAD"),
    );
    expect(
      git(f.w.worktree_path, "show", completion.final_commit + ":" + report),
    ).toBe(reportText);
    expect(
      git(f.w.worktree_path, "log", "--format=%s", "--", report).split("\n"),
    ).toEqual(["Record result and report for Worker " + f.w.worker_id]);
    expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBe(
      completion.final_commit,
    );
    const closed = f.service.closeWorker(f.w.worker_id, session, "closed-1");
    const result = f.db.worker(f.s.research_id, f.w.worker_id);
    expect(result.status).toBe("completed");
    expect(f.db.events(f.s.research_id, closed.seq - 1)[0]?.type).toBe(
      "worker_completed",
    );
    expect(f.service.research().status).toBe("running");
    expect(f.service.frontier().map((w) => w.worker_id)).toEqual([
      f.w.worker_id,
    ]);
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "succeeded",
    );
    expect(() => f.service.resume()).toThrow("already running");
  });
  it("rejects intermediate code changes even if they are reverted while completion records are saved", async () => {
    const f = await serviceFixture();
    const session = {
      file_path: "/native/worker.jsonl",
      session_id: "worker",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    };
    await successfulExecution(f);
    const source = join(f.w.worktree_path, "src/model.js");
    const original = await readFile(source, "utf8");
    const candidate = f.service.validateWorker.bind(f.service);
    let checks = 0;
    const spy = vi
      .spyOn(f.service, "validateWorker")
      .mockImplementation(async (...args) => {
        if (++checks === 2) {
          await writeFile(source, "// unmeasured concurrent change\n");
          git(f.w.worktree_path, "add", "src/model.js");
          git(f.w.worktree_path, "commit", "-qm", "concurrent change");
          await writeFile(source, original);
          git(f.w.worktree_path, "add", "src/model.js");
          git(f.w.worktree_path, "commit", "-qm", "revert concurrent change");
        }
        return candidate(...args);
      });
    await expect(
      f.service.complete(
        f.w.worker_id,
        "Measured result",
        session,
        "concurrent-revert",
        "completed",
      ),
    ).rejects.toThrow("HEAD changed while recording");
    spy.mockRestore();
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    expect(
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
    ).toHaveLength(0);
  });

  it("does not resume completion after a database rollback", async () => {
    const f = await serviceFixture();
    const session = {
      file_path: "/native/worker.jsonl",
      session_id: "worker",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    };
    await successfulExecution(f);
    const saveWorker = f.db.saveWorker.bind(f.db);
    const spy = vi
      .spyOn(f.db, "saveWorker")
      .mockImplementationOnce((m, worker) => {
        saveWorker(m, worker);
        throw new Error("simulated database write failure");
      });
    const complete = () =>
      f.service.complete(
        f.w.worker_id,
        "Measured result",
        session,
        "retry-database",
        "completed",
      );
    await expect(complete()).rejects.toThrow(
      "simulated database write failure",
    );
    spy.mockRestore();
    const savedCommit = await head(f.w.worktree_path);
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    expect(
      f.db
        .events(f.s.research_id, 0)
        .filter((event) => event.type === "result_recorded"),
    ).toHaveLength(0);
    await expect(complete()).rejects.toThrow("No successful runs");
    expect(await head(f.w.worktree_path)).toBe(savedCommit);
    expect(
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
    ).toHaveLength(0);
  });

  it("reports completion storage failure without asking the Worker to repair files", async () => {
    const f = await serviceFixture();
    await successfulExecution(f);
    const commands = await import("../../src/resources/commands.js");
    const execute = commands.executeCommand;
    const spy = vi
      .spyOn(commands, "executeCommand")
      .mockImplementation((...args) => {
        if (args[0] === "git" && args[1]?.includes("commit"))
          return Promise.reject(new Error("Git write failed"));
        return execute(...args);
      });
    try {
      await expect(
        f.service.complete(
          f.w.worker_id,
          "Report",
          deliverySession,
          "save-report",
          "completed",
        ),
      ).rejects.toMatchObject({
        code: "agent_storage_failed",
        message: expect.stringContaining("Git write failed"),
      });
    } finally {
      spy.mockRestore();
    }
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    expect(await readFile(join(f.w.experiment_path, "report.md"), "utf8")).toBe(
      "Report\n",
    );
    expect(
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
    ).toHaveLength(0);
  });

  it("treats max_concurrent_workers as temporary capacity and applies each configured limit independently", async () => {
    const f = await serviceFixture();
    f.db.mutate(f.s.research_id, "limit", (m) => {
      m.research.limits.max_concurrent_workers = 1;
    });
    await expect(
      f.service.launch(
        null,
        f.assignment,
        "Explore the assigned research direction",
        f.source,
        "launch-2",
        f.actor,
      ),
    ).rejects.toThrow("capacity");
    expect(f.service.research().status).toBe("running");
    patchWorker(f.service, f.w.worker_id, { status: "failed" });
    const next = await f.service.launch(
      null,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "launch-2",
      f.actor,
    );
    expect(next.result.worker_id).not.toBe(f.w.worker_id);
  });
  it("replays an accepted assignment after budget exhaustion", async () => {
    const f = await serviceFixture(1);
    const retry = await f.service.launch(
      null,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "launch-1",
      f.actor,
    );
    expect(retry.duplicate).toBe(true);
    expect(retry.result.worker_id).toBe(f.w.worker_id);
    expect(f.service.research().worker_launches).toBe(1);
  });
  it("does not use review feedback as an experiment admission gate", async () => {
    const f = await serviceFixture();
    await passReview(f);
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.validateWorker(f.w.worker_id);
    await acceptReview(
      f,
      f.w.worker_id,
      {
        reviewed_commit: candidate.commit,

        decision: "approved",

        feedback: "Missing detail",
        session: null,
      },
      "review-2",
    );
    await expect(
      f.service.beginEvaluation(f.w.worker_id, "node src/model.js", "run-1"),
    ).resolves.toMatchObject({ result: { status: "starting" } });
  });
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
      f.service.finishEvaluation(
        e.evaluation_id,
        1,
        "changed retry",
        "finish-1",
      ),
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
      f.service.evaluationProcess(
        evaluation.evaluation_id,
        999999999,
        "fixture",
      );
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
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id)).toEqual(
      reconciled,
    );
    expect(f.db.getResearch(f.s.research_id).state_version).toBe(seq);
  });
  it("rejects new proposals after the wall deadline without pausing accepted work", async () => {
    const f = await serviceFixture();
    f.db.mutate(f.s.research_id, "deadline", (m) => {
      m.research.limits.max_walltime = 0.001;
      m.research.created_at = Date.now() - 1000;
    });
    await expect(
      f.service.launch(
        null,
        f.assignment,
        "Explore the assigned research direction",
        f.source,
        "new",
        f.actor,
      ),
    ).rejects.toThrow("budget exhausted");
    expect(f.service.research().pause_reason).toBeNull();
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(
      f.db
        .messages(f.s.research_id)
        .some((m) => m.kind === "pause" && m.role === "researcher"),
    ).toBe(false);
  });
  it("rejects non-finite auxiliary JSON numbers", async () => {
    const f = await serviceFixture();
    expect(() =>
      readMetrics(
        '{"primary":{"loss":0},"auxiliary":{"observation":{"overflow":1e999}}}',
        { task: researchTask(f.s) },
      ),
    ).toThrow("finite JSON");
  });
});

it("inherits the parent's fixed delivery commit and keeps null dispatch on the imported baseline", async () => {
  const f = await serviceFixture();
  const completed = git(f.w.worktree_path, "rev-parse", "HEAD");
  patchWorker(f.service, f.w.worker_id, {
    status: "completed",
    final_commit: completed,
    session: {
      file_path: "native.jsonl",
      session_id: "native",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    },
  });
  git(
    f.w.worktree_path,
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "metadata-only revision",
  );
  expect(git(f.w.worktree_path, "rev-parse", "HEAD")).not.toBe(completed);
  const child = await f.service.launch(
    f.w.worker_id,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "from-parent",
    f.actor,
  );
  expect(
    f.db.worker(f.s.research_id, child.result.worker_id).parent_commit,
  ).toBe(completed);
  await writeFile(join(f.w.worktree_path, "src/model.js"), "unmeasured code");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "unmeasured change");
  await expect(
    f.service.launch(
      f.w.worker_id,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "changed-parent",
      f.actor,
    ),
  ).rejects.toThrow("changed after completion");
  git(
    f.repo,
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "advance user branch",
  );
  const fresh = await f.service.launch(
    null,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "fresh-baseline",
    f.actor,
  );
  expect(
    f.db.worker(f.s.research_id, fresh.result.worker_id).parent_commit,
  ).toBe(f.s.baseline.commit);
});

it("replaces the latest refresh handoff and returns only its path", async () => {
  const f = await serviceFixture();
  const handoff = "# Handoff\r\n\r\nWorker " + f.w.worker_id + " is running.";
  const first = await f.service.refresh(handoff, "refresh-1", f.actor);
  expect(first.result).toEqual({
    handoff_path: "researcher_handoff.md",
  });
  const saved = await readFile(
    join(f.s.directory, first.result.handoff_path),
    "utf8",
  );
  expect(saved).toBe("# Handoff\n\nWorker " + f.w.worker_id + " is running.\n");
  expect(f.db.getResearch(f.s.research_id).researcher_status).toBe("idle");
  expect(f.db.messages(f.s.research_id, true)).toHaveLength(0);
  expect(
    f.db.metadata("researcher_context:" + f.s.research_id),
  ).toBeUndefined();
  const replay = await f.service.refresh(handoff, "refresh-1", f.actor);
  expect(replay.result).toEqual(first.result);
  f.service.completeRefresh("refresh-1");
  const successor = { ...f.actor };
  const second = await f.service.refresh(
    "# Latest conclusions",
    "refresh-2",
    successor,
  );
  expect(second.result).toEqual(first.result);
  expect(
    await readFile(join(f.s.directory, second.result.handoff_path), "utf8"),
  ).toBe("# Latest conclusions\n");
  expect(
    (await readdir(f.s.directory)).filter((name) => name.includes("handoff")),
  ).toEqual(["researcher_handoff.md"]);
  const pending = f.db
    .messages(f.s.research_id, true)
    .filter((m) => m.kind === "handoff");
  expect(pending).toHaveLength(0);
});

it.each([
  ["empty", ""],
  ["whitespace", "   \n"],
  ["long", "# Handoff\n" + "evidence ".repeat(5000)],
])(
  "accepts a %s refresh handoff without a content-length gate",
  async (label, handoff) => {
    const f = await serviceFixture();
    const accepted = await f.service.refresh(
      handoff!,
      "refresh-" + label,
      f.actor,
    );
    const saved = await readFile(
      join(f.s.directory, accepted.result.handoff_path),
      "utf8",
    );
    expect(saved).toBe(handoff!.replace(/\r\n/g, "\n").replace(/\n?$/, "\n"));
    expect(
      f.db.messages(f.s.research_id, true).filter((m) => m.kind === "handoff"),
    ).toHaveLength(0);
  },
);

it("queues a Worker result during refresh for the same Researcher without waiting for the Worker", async () => {
  const f = await serviceFixture();
  await successfulExecution(f);
  const before = f.db.worker(f.s.research_id, f.w.worker_id);
  await f.service.refresh(
    "# Continue the current research",
    "refresh-while-running",
    f.actor,
  );
  expect(f.service.research().researcher_status).toBe("idle");
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toEqual(before);
  expect(before.status).toBe("running");

  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await f.service.complete(
    f.w.worker_id,
    "# Measured result",
    session,
    "complete-during-refresh",
    "completed",
  );
  f.service.closeWorker(f.w.worker_id, session, "close-during-refresh");
  expect(f.service.research().researcher_status).toBe("idle");
  const notice = f.db
    .messages(f.s.research_id, true)
    .find((m) => m.kind === "result")!;
  expect(notice).toMatchObject({
    worker_id: f.w.worker_id,
    mode: "queue",
    acknowledged_at: null,
  });

  f.service.completeRefresh("refresh-while-running");
  expect(f.db.messages(f.s.research_id, true)).toContainEqual(notice);
  const successor = { ...f.actor };
  f.service.acknowledge(
    [notice.message_id],
    successor,
    "successor-received-result",
  );
  expect(
    f.db
      .messages(f.s.research_id, true)
      .some((m) => m.message_id === notice.message_id),
  ).toBe(false);
});

async function acceptReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  workerId: string,
  result: Parameters<ResearchService["acceptReview"]>[1],
  requestId: string,
) {
  f.service.startReview(
    workerId,
    { commit: result.reviewed_commit },
    requestId,
    "reviewer-" + requestId,
  );
  return f.service.acceptReview(workerId, result, requestId, requestId);
}

it("requires approval before running each changed implementation", async () => {
  const f = await serviceFixture();
  const start = (key: string) =>
    f.service.beginEvaluation(f.w.worker_id, "node src/model.js", key);
  await expect(start("unreviewed")).rejects.toThrow("require approval");
  const candidate = await f.service.validateWorker(f.w.worker_id);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,
      decision: "changes_requested",
      feedback:
        "The Markdown says approved, but the structured decision requires fixes.",
      session: null,
    },
    "changes",
  );
  await expect(start("rejected")).rejects.toThrow("require approval");
  await passReview(f, "approved");
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// changed after approval\n",
  );
  await expect(start("dirty")).rejects.toThrow("Keep the worktree clean");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "new version");
  await expect(start("new-commit")).rejects.toThrow("require approval");
  await passReview(f, "new-approval");
  const admitted = await start("approved-version");
  expect(admitted.result.code_commit).toBe(await head(f.w.worktree_path));
});

async function measuredRun(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key: string,
  loss = 1,
) {
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate --output-dir run",
      key,
    )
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
      primary: { loss },
      auxiliary: { observation: "measured" },
    }),
  );
  await writeFile(join(run.output_directory, "execution.log"), "finished\n");
  await writeFile(
    join(run.output_directory, "checkpoint.pt"),
    "checkpoint payload\n",
  );
  await writeFile(
    join(run.output_directory, "latency-samples.json"),
    "[1,2,3]\n",
  );
  const finished = await f.service.finishEvaluation(
    run.evaluation_id,
    0,
    null,
    key + "-finished",
  );
  expect(finished.result).toMatchObject({ status: "succeeded", error: null });
  return finished.result;
}

it.each(["*.json", "evo-*/report.md", "evo-*/"])(
  "records a measured completion when project ignore rules match its documents (%s)",
  async (pattern) => {
    const f = await serviceFixture();
    await writeFile(
      join(f.w.worktree_path, ".gitignore"),
      "src/ignored.js\n.evoresearch/\n" + pattern + "\n",
    );
    git(f.w.worktree_path, "add", ".gitignore");
    git(f.w.worktree_path, "commit", "-qm", "declare generated files");
    await passReview(f, "ignored-documents-approved");
    const run = await measuredRun(f, "ignored-documents-run");

    const completed = (
      await f.service.complete(
        f.w.worker_id,
        "# Measured implementation\n\nSee the saved run outputs.",
        deliverySession,
        "ignored-documents-completed",
        "completed",
      )
    ).result;
    expect(completed.result).toMatchObject({
      selected_runs: [run.run_number],
      primary: { loss: 1 },
    });
    const records = experimentRelativePath(f.w);
    expect(
      JSON.parse(
        git(
          f.w.worktree_path,
          "show",
          completed.final_commit + ":" + records + "/result.json",
        ),
      ),
    ).toEqual(completed.result);
    expect(
      git(
        f.w.worktree_path,
        "show",
        completed.final_commit + ":" + records + "/report.md",
      ),
    ).toContain("# Measured implementation");
    expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  },
);

it("records and displays LFS-backed result and report content after a measured run", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "metrics.json filter=lfs diff=lfs merge=lfs -text\n" +
      "result.json filter=lfs diff=lfs merge=lfs -text\n" +
      "report.md filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(
    f.w.worktree_path,
    "commit",
    "-qm",
    "store measurements and reports with LFS",
  );
  await passReview(f, "lfs-documents-approved");
  const run = await measuredRun(f, "lfs-documents-run");
  const completed = (
    await f.service.complete(
      f.w.worker_id,
      "# Measured implementation\n\nSee the saved run outputs.",
      deliverySession,
      "lfs-documents-completed",
      "completed",
    )
  ).result;
  expect(completed.result?.selected_runs).toEqual([run.run_number]);
  const { readArtifact } = await import("../../src/server/artifacts.js");
  for (const kind of ["report", "result"] as const) {
    const path =
      experimentRelativePath(f.w) +
      "/" +
      kind +
      (kind === "report" ? ".md" : ".json");
    expect(
      git(f.w.worktree_path, "show", completed.final_commit + ":" + path),
    ).toContain("version https://git-lfs.github.com/spec/v1");
    const content = await readCommittedText(
      f.repo,
      completed.final_commit,
      path,
    );
    expect(
      await readArtifact(f.db, f.s.research_id, {
        workerId: f.w.worker_id,
        kind,
        evaluationId: null,
      }),
    ).toBe(content);
    if (kind === "result")
      expect(JSON.parse(content)).toEqual(completed.result);
    else expect(content).toContain("# Measured implementation");
  }
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
});

it("archives every repetition with LFS outputs while retaining implementation approval", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\nmetrics.json filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(f.w.worktree_path, "commit", "-qm", "prepare artifact tracking");
  await passReview(f);
  const approved = await head(f.w.worktree_path);
  const first = await measuredRun(f, "repetition-1", 1);
  const originalMetrics = await readFile(
    join(first.output_directory, "metrics.json"),
    "utf8",
  );
  await writeFile(
    join(first.output_directory, "metrics.json"),
    originalMetrics.replace('"loss":1', '"loss":99'),
  );
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "tampered-measurement",
    ),
  ).rejects.toThrow("metrics.json");
  await writeFile(
    join(first.output_directory, "metrics.json"),
    originalMetrics,
  );
  const second = await measuredRun(f, "repetition-2", 3);
  expect(first.code_commit).toBe(approved);
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(await head(f.w.worktree_path)).toBe(second.output_commit);
  expect(f.db.reviews(f.s.research_id)[0]?.reviewed_commit).toBe(approved);
  await expect(f.service.validateWorker(f.w.worker_id)).resolves.toHaveProperty(
    "commit",
    second.output_commit,
  );
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  const session = deliverySession;
  expect(
    git(
      f.w.worktree_path,
      "show",
      "HEAD:" + experimentRelativePath(f.w) + "/run-1/checkpoint.pt",
    ),
  ).toContain("version https://git-lfs.github.com/spec/v1");
  await f.service.complete(
    f.w.worker_id,
    "# Report",
    session,
    "finished-repetitions",
    "completed",
  );
  expect(
    f.db.worker(f.s.research_id, f.w.worker_id).result?.selected_runs,
  ).toEqual([1, 2]);
  expect(f.db.reviews(f.s.research_id)).toHaveLength(1);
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
    expect(finished.result.error).toContain(run.code_commit);
    expect(finished.result.error).toContain(run.output_directory);
    expect(finished.result.error).toContain(
      "No files were committed automatically",
    );
    expect(finished.result.error).toContain("will not be aggregated");
    expect(finished.result.error).toContain("request_review()");
    expect(finished.result.error).toContain("next allocated run number");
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

const deliverySession = {
  file_path: "/native/worker.jsonl",
  session_id: "worker",
  leaf_id: "last",
  last_entry_id: "last",
  branch_hash: "0".repeat(64),
};

it("cleanly returns to archived outputs and aggregates only runs on the delivered branch", async () => {
  const f = await serviceFixture();
  await passReview(f, "original-approval");
  const first = await measuredRun(f, "original-run", 1);
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// other version\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "other version");
  await passReview(f, "other-approval");
  await measuredRun(f, "other-run", 9);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  expect(
    await stat(join(f.w.experiment_path, "run-2")).catch(() => null),
  ).toBeNull();
  // Run 1 remains committed; changing it is rejected even after rollback.
  await writeFile(join(first.output_directory, "checkpoint.pt"), "changed");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "tampered-return"),
  ).rejects.toThrow(/run files|checkpoint.pt/i);
  await writeFile(
    join(first.output_directory, "checkpoint.pt"),
    "checkpoint payload\n",
  );
  const third = await measuredRun(f, "returned-run", 3);
  expect(git(f.w.worktree_path, "rev-parse", third.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(f.db.reviews(f.s.research_id)).toHaveLength(2);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Returned version",
    deliverySession,
    "returned-complete",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [1, 3],
    primary: { loss: 2 },
  });
  expect(completed.result.final_commit).toBe(await head(f.w.worktree_path));
});

it("groups runs by the reviewed commit and respects a later rejection", async () => {
  const f = await serviceFixture();
  await passReview(f, "initial-approval");
  await measuredRun(f, "first-evidence-run", 1);
  await passReview(f, "evidence-approval");
  await measuredRun(f, "second-evidence-run", 3);
  const commit = await head(f.w.worktree_path);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: commit,
      decision: "changes_requested",
      feedback: "An evaluation condition needs verification.",
      session: null,
    },
    "delivery-rejected",
  );
  await expect(
    f.service.complete(
      f.w.worker_id,
      "# Report",
      deliverySession,
      "rejected-completion",
      "completed",
    ),
  ).rejects.toThrow("review of this implementation requests changes");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "rejected-run"),
  ).rejects.toThrow("require approval");
  await passReview(f, "delivery-approved");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "# New approval",
      deliverySession,
      "unmeasured-approval",
      "completed",
    ),
  ).rejects.toThrow("No successful runs");
  const measured = await measuredRun(f, "new-approval-run", 5);
  expect(measured.code_commit).toBe(commit);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Verified report",
    deliverySession,
    "verified-completion",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [3],
    primary: { loss: 5 },
  });
});

it.each(["completed", "abandoned"] as const)(
  "protects previously reviewed artifacts when closing as %s",
  async (status) => {
    const f = await serviceFixture();
    await passReview(f, "artifact-approval");
    const run = await measuredRun(f, "artifact-run");
    await passReview(f, "saved-artifact-review");
    await writeFile(join(run.output_directory, "checkpoint.pt"), "replacement");
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "replace saved checkpoint");
    await expect(
      f.service.complete(
        f.w.worker_id,
        "# Report",
        deliverySession,
        "tampered-completion",
        status,
      ),
    ).rejects.toThrow(/run files|checkpoint.pt/i);
  },
);

it("retains a prior approval when a later review fails without a decision", async () => {
  const f = await serviceFixture();
  await passReview(f, "usable-approval");
  const candidate = await f.service.validateWorker(f.w.worker_id);
  f.service.startReview(
    f.w.worker_id,
    candidate,
    "failed-review",
    "failed-reviewer",
  );
  f.service.finishReviewError(
    "failed-review",
    "Provider unavailable",
    "review",
  );
  // The supervisor returns control to the Worker after reporting review failure.
  patchWorker(f.service, f.w.worker_id, { status: "running" });
  const run = await measuredRun(f, "after-review-error");
  expect(run.code_commit).toBe(candidate.commit);
});

it("reuses original approval after cleanly returning to an archived LFS run", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\nmetrics.json filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(f.w.worktree_path, "commit", "-qm", "configure LFS");
  await passReview(f, "lfs-original");
  const first = await measuredRun(f, "lfs-first");
  await passReview(f, "lfs-saved");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "lfs-return");
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
});

it("discards rolled-back output from delivery while retaining run numbering and Git archives", async () => {
  const f = await serviceFixture();
  await passReview(f, "initial-review");
  const first = await measuredRun(f, "discarded-run", 9);
  git(f.w.worktree_path, "reset", "--hard", first.code_commit);
  expect(await stat(first.output_directory).catch(() => null)).toBeNull();
  const second = await measuredRun(f, "replacement-run", 1);
  expect(second.run_number).toBe(2);
  expect(second.code_commit).toBe(first.code_commit);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Replacement measurement",
    deliverySession,
    "replacement-complete",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [2],
    primary: { loss: 1 },
  });
  expect(
    git(
      f.w.worktree_path,
      "show",
      first.output_commit +
        ":" +
        experimentRelativePath(f.w) +
        "/run-1/metrics.json",
    ),
  ).toContain('"loss":9');
  expect(
    git(
      f.w.worktree_path,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/evoresearch/runs/",
    ),
  ).toContain(first.output_commit);
});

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

it("does not inherit approval across an unrecorded empty commit", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "before-empty-commit");
  git(f.w.worktree_path, "commit", "--allow-empty", "-qm", "manual checkpoint");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "unrecorded-empty"),
  ).rejects.toThrow("require approval");
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toHaveLength(1);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "returned-output");
  expect(second.run_number).toBe(2);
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

it("requires review for manually saved run-only output, then inherits that new approval through automatic repetitions", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const approved = await head(f.w.worktree_path);
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "manual-only-output",
    )
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(
    join(run.output_directory, "execution.log"),
    "failed experiment\n",
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "unexpected change\n",
  );
  const result = (
    await f.service.finishEvaluation(
      run.evaluation_id,
      1,
      "Shell failed",
      "manual-only-finish",
    )
  ).result;
  expect(result.output_commit).toBeNull();
  expect(await head(f.w.worktree_path)).toBe(approved);
  git(f.w.worktree_path, "restore", "src/model.js");
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save failed run outputs only");
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "manual-only-unreviewed",
    ),
  ).rejects.toThrow("require approval");
  await passReview(f, "manual-output-approval");
  const second = await measuredRun(f, "after-manual-approval");
  await measuredRun(f, "repeat-after-manual-approval");
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const fourth = await measuredRun(f, "reset-approved-output");
  expect(fourth.run_number).toBe(4);
  expect(git(f.w.worktree_path, "rev-parse", fourth.output_commit! + "^")).toBe(
    second.output_commit,
  );
  const recorded = f.db.evaluation(f.s.research_id, run.evaluation_id);
  expect(recorded.output_commit).toBeNull();
  expect(recorded.status).toBe("failed");
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toHaveLength(2);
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

it("does not retry a failed output save during later validation or completion", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(f.w.worker_id, "evaluate", "save-failure")
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "measurement finished\n");
  await writeFile(
    join(run.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 1 },
      auxiliary: { observation: "measured" },
    }),
  );
  const commands = await import("../../src/resources/commands.js");
  const execute = commands.executeCommand;
  const spy = vi
    .spyOn(commands, "executeCommand")
    .mockImplementation((...args) => {
      if (args[0] === "git" && args[1]?.includes("commit-tree"))
        return Promise.reject(new Error("Cannot create output commit"));
      return execute(...args);
    });
  try {
    await expect(
      f.service.finishEvaluation(
        run.evaluation_id,
        0,
        null,
        "save-failed-finish",
      ),
    ).rejects.toMatchObject({ code: "agent_storage_failed" });
  } finally {
    spy.mockRestore();
  }
  const finished = f.db.evaluation(f.s.research_id, run.evaluation_id);
  expect(finished).toMatchObject({
    status: "failed",
    output_commit: null,
    archive_error: "Cannot create output commit",
  });
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  await expect(f.service.validateWorker(f.w.worker_id)).rejects.toThrow(
    "Keep the worktree clean",
  );
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  git(f.w.worktree_path, "add", "-f", run.output_directory);
  git(f.w.worktree_path, "commit", "-qm", "save files manually");
  await f.service.validateWorker(f.w.worker_id);
  await expect(
    f.service.complete(
      f.w.worker_id,
      "No accepted run",
      deliverySession,
      "cannot-complete",
      "completed",
    ),
  ).rejects.toThrow();
  expect(f.db.evaluation(f.s.research_id, run.evaluation_id)).toMatchObject({
    status: "failed",
    output_commit: null,
  });
});

it("keeps successful measurements across an ordinary failed repetition and saves its log", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "first-success", 1);
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "ordinary-failure",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "transient failure\n");
  const done = (
    await f.service.finishEvaluation(
      failed.evaluation_id,
      1,
      "transient failure",
      "ordinary-failure-finished",
    )
  ).result;
  expect(done).toMatchObject({
    status: "failed",
    output_commit: expect.any(String),
    metrics: null,
  });
  const third = await measuredRun(f, "third-success", 3);
  expect(git(f.w.worktree_path, "rev-parse", third.output_commit! + "^")).toBe(
    done.output_commit,
  );
  expect([first.code_commit, failed.code_commit, third.code_commit]).toEqual([
    first.code_commit,
    first.code_commit,
    first.code_commit,
  ]);
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toHaveLength(1);

  const completed = await f.service.complete(
    f.w.worker_id,
    "# Repeated measurements including a failed run",
    deliverySession,
    "complete-repeated-with-failure",
    "completed",
  );
  const result = completed.result.result!;
  expect(result.selected_runs).toEqual([first.run_number, third.run_number]);
  expect(result.primary.loss).toBe(2);
});

it("preserves prior runs after a workspace violation but excludes them from the repaired implementation", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "original-success", 1);
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "mutating-experiment",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "experiment changed source\n");
  await writeFile(
    join(failed.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: "invalid measurement" },
    }),
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "changed during experiment\n",
  );
  const rejected = (
    await f.service.finishEvaluation(
      failed.evaluation_id,
      0,
      null,
      "mutation-finished",
    )
  ).result;
  expect(rejected).toMatchObject({
    status: "failed",
    metrics: null,
    output_commit: null,
  });
  expect(await head(f.w.worktree_path)).toBe(first.output_commit);
  expect(f.db.evaluation(f.s.research_id, first.evaluation_id).status).toBe(
    "succeeded",
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "repaired implementation\n",
  );
  git(f.w.worktree_path, "add", ".");
  git(
    f.w.worktree_path,
    "commit",
    "-qm",
    "repair implementation and preserve failed output",
  );
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "unreviewed-repair"),
  ).rejects.toThrow("require approval");
  await passReview(f, "repaired-approved");
  const { selectResultRuns } =
    await import("../../src/evaluation/run-selection.js");
  const select = async () => {
    const { selected } = await selectResultRuns(
      f.w,
      await head(f.w.worktree_path),
      f.db.evaluations(f.s.research_id, f.w.worker_id),
      f.db.reviews(f.s.research_id, f.w.worker_id),
    );
    return selected.map((run) => run.run_number);
  };
  await expect(select()).rejects.toThrow("No successful runs");
  const third = await measuredRun(f, "repaired-success", 3);
  expect(await select()).toEqual([third.run_number]);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  expect(await select()).toEqual([first.run_number]);
  expect(
    f.db.evaluation(f.s.research_id, failed.evaluation_id).output_commit,
  ).toBeNull();
});

it("completes the current HEAD's measured version after reset, not the last reviewed version", async () => {
  const f = await serviceFixture();
  await passReview(f, "version-a-approved");
  const first = await measuredRun(f, "version-a-first", 1);
  const second = await measuredRun(f, "version-a-second", 3);
  await writeFile(join(f.w.worktree_path, "src/model.js"), "version B\n");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "implement version B");
  await passReview(f, "version-b-approved");
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "version-b-failed",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "version B failed\n");
  await f.service.finishEvaluation(
    failed.evaluation_id,
    1,
    "evaluation failed",
    "version-b-finished",
  );
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Version B",
      deliverySession,
      "complete-version-b",
      "completed",
    ),
  ).rejects.toThrow(
    `No successful runs are available for the implementation at current HEAD ${await head(f.w.worktree_path)} with saved outputs retained in its history. Cannot generate a valid result.json or complete this Worker as completed.`,
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const strayFile = join(f.w.worktree_path, "uncommitted.tmp");
  await writeFile(strayFile, "unfinished work\n");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Version A",
      deliverySession,
      "complete-dirty-a",
      "completed",
    ),
  ).rejects.toThrow("Keep the worktree clean");
  await rm(strayFile);
  const finished = (
    await f.service.complete(
      f.w.worker_id,
      "Deliver measured version A",
      deliverySession,
      "complete-clean-a",
      "completed",
    )
  ).result;
  expect(finished.result?.selected_runs).toEqual([
    first.run_number,
    second.run_number,
  ]);
  expect(finished.result?.primary.loss).toBe(2);
  expect(finished.final_commit).toBe(await head(f.w.worktree_path));
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
});

it("keeps one code commit across repetitions and reapproval of the same SHA, filtering outputs by HEAD", async () => {
  const f = await serviceFixture();
  await passReview(f, "first-approval");
  const first = await measuredRun(f, "first-repeat", 1);
  git(f.w.worktree_path, "reset", "--hard", first.code_commit);
  await passReview(f, "same-sha-approved-again");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "second-repeat", 3);
  expect(git(f.w.worktree_path, "rev-parse", first.output_commit! + "^")).toBe(
    first.code_commit,
  );
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(second.code_commit).toBe(first.code_commit);
  const { selectResultRuns } =
    await import("../../src/evaluation/run-selection.js");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const earlier = await selectResultRuns(
    f.w,
    await head(f.w.worktree_path),
    f.db.evaluations(f.s.research_id, f.w.worker_id),
    f.db.reviews(f.s.research_id, f.w.worker_id),
  );
  expect(earlier.selected.map((run) => run.run_number)).toEqual([1]);
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Repeated measurements",
    deliverySession,
    "repeated-completion",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [1, 2],
    primary: { loss: 2 },
  });
});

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
  expect(await head(f.w.worktree_path)).toBe(before);
  expect(await readFile(run.log_path, "utf8")).toBe(
    "unconfirmed finished output\n",
  );
});

import { readMetrics } from "../src/evaluation/metrics.js";
import { afterEach, describe, it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker } from "../src/protocol/index.js";
import { hash } from "../src/util.js";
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
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_seq: 0,
    status: "running",
    pause_reason: null,
    accepted_proposals: 0,
    researcher_epoch: 0,
    researcher_session: null,
    researcher_status: "idle",
    address: null,
    instance_id: null,
    owner_pid: null,
    owner_start: null,
    last_error: null,
    limits,
    config: mergeConfig(),
    task: {
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_commit: commit,
      title: "Fixture",
      goal: "Minimize loss",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      scope: {
        allow: ["src/**", "evo-*/**"],
        deny: ["src/protected.ts"],
        description: "Edit only src and own records",
      },
      evaluation: {
        command: "node src/model.js",
        working_directory: ".",
        setup_commands: [],
        description: "fixed",
        pass_environment: [],
        inputs: [],
      },
      limits,
    },
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.task.base_commit,
    status: "queued",
    assignment: "# Proposal",
    assignment_hash: hash("# Proposal"),
    assignment_title: "Proposal",
    worktree: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    record_directory: "evo-" + workerId,
    created_at: Date.now(),
    completed_at: null,

    completed_seq: null,
    final_commit: null,
    candidate_commit: null,
    code_hash: null,
    report_path: null,
    metrics: null,
    session: null,
    source: {
      session: null,
      state_seq: 1,
      assignment_hash: hash("# Proposal"),
      config: s.config.effective,
    },
    error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import {
  createWorktree,
  validateCandidate,
  safePath,
  head,
} from "../src/git.js";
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
async function preparedWorker() {
  const { root, repo, commit } = await repository();
  const s = research(repo, "abcdefghijkl", commit),
    w = worker(s);
  await createWorktree(s.task, w);
  await mkdir(join(w.worktree, w.record_directory));
  await writeFile(
    join(w.worktree, w.record_directory, "assignment.md"),
    w.assignment,
  );
  git(w.worktree, "add", w.record_directory + "/assignment.md");
  git(w.worktree, "commit", "--quiet", "-m", "assignment");
  return { root, repo, s, w };
}

import { ResearchService, type Actor } from "../src/supervisor/service.js";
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
    epoch: 0,
    token: db.issueToken(s.research_id, "researcher"),
  };
  const source = {
    session: null,
    state_seq: 1,
    assignment_hash: "",
    config: s.config.effective,
  };
  const accepted = await service.launch(
    null,
    assignment,
    source,
    "launch-1",
    actor,
  );
  const w = db.worker(s.research_id, accepted.result.worker_id);
  await createWorktree(s.task, w);
  await mkdir(join(w.worktree, w.record_directory));
  await writeFile(
    join(w.worktree, w.record_directory, "assignment.md"),
    w.assignment,
  );
  git(w.worktree, "add", w.record_directory + "/assignment.md");
  git(w.worktree, "commit", "--quiet", "-m", "assignment");
  service.updateWorker(w.worker_id, { status: "running" });
  return { root, repo, db, s, service, actor, w, source, assignment };
}
async function passReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key = "review-1",
) {
  f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.candidate(f.w.worker_id);
  return f.service.acceptReview(
    f.w.worker_id,
    {
      candidate_commit: candidate.commit,
      code_hash: candidate.code_hash,
      verdict: "pass",
      feedback: "Faithful",
      evidence: [candidate.commit],
      session: null,
    },
    key,
  );
}
it.each(["pass", "needs_decision"] as const)(
  "allows repeated repairs until the Reviewer returns %s",
  async (verdict) => {
    const f = await serviceFixture();
    for (let attempt = 0; attempt < 4; attempt++) {
      f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
      const candidate = await f.service.candidate(f.w.worker_id, true);
      await f.service.acceptReview(
        f.w.worker_id,
        {
          candidate_commit: candidate.commit,
          code_hash: candidate.code_hash,
          verdict: attempt < 3 ? "repair_required" : verdict,
          feedback:
            attempt < 3 ? "Fix the implementation" : "Final review decision",
          evidence: [candidate.commit],
          session: null,
        },
        "repair-review-" + attempt,
      );
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(
        attempt === 3 && verdict === "needs_decision"
          ? "needs_decision"
          : "running",
      );
    }
    expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toHaveLength(4);
    if (verdict === "needs_decision")
      expect(
        f.db
          .messages(f.s.research_id)
          .some(
            (m) =>
              m.kind === "needs_decision" &&
              m.text.includes("Final review decision"),
          ),
      ).toBe(true);
  },
);

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
) {
  await passReview(f);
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
  await writeFile(
    join(e.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: ["stable", true] },
    }),
  );
  await f.service.finishEvaluation(e.evaluation_id, 0, null, "finish-1");
  return e;
}

describe("research lifecycle", () => {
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
    });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");

    await writeFile(
      join(f.w.worktree, "src/model.js"),
      'console.log("repaired");\n',
    );
    git(f.w.worktree, "add", "src/model.js");
    git(f.w.worktree, "commit", "--quiet", "-m", "repair implementation");
    await expect(
      f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "unreviewed-retry",
      ),
    ).rejects.toThrow("review");
    await passReview(f, "repair-review");
    const retry = (
      await f.service.beginEvaluation(
        f.w.worker_id,
        "node src/model.js",
        "repaired-execution",
      )
    ).result;
    expect(retry.run_number).toBe(2);
    expect(retry.code_hash).not.toBe(failed.code_hash);
    f.service.evaluationProcess(
      retry.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(retry.output_directory);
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
    const report = f.w.record_directory + "/report.md";
    await writeFile(
      join(f.w.worktree, report),
      "run-1 failed; run-2 succeeded on repaired code.",
    );
    git(f.w.worktree, "add", f.w.record_directory);
    await writeFile(
      join(f.w.worktree, f.w.record_directory, "result.json"),
      JSON.stringify({
        primary: { loss: 0.4 },
        auxiliary: { observation: "Recovered after repair" },
        selected_runs: [2],
      }),
    );
    git(f.w.worktree, "add", f.w.record_directory);
    git(f.w.worktree, "commit", "--quiet", "-m", "record recovered result");
    await f.service.complete(
      f.w.worker_id,
      {
        path: "/native/worker.jsonl",
        session_id: "native",
        leaf_id: "last",
        branch_hash: "0".repeat(64),
      },
      "recovered-result",
    );
    expect(
      f.db.worker(f.s.research_id, f.w.worker_id).metrics?.primary.loss,
    ).toBe(0.4);
    expect(f.db.evaluation(f.s.research_id, failed.evaluation_id).status).toBe(
      "failed",
    );
  });

  it("keeps one Worker active across repeated runs and allocates unpadded run numbers", async () => {
    const f = await serviceFixture();
    const first = await successfulExecution(f);
    expect(first.output_directory).toBe(
      join(f.w.worktree, f.w.record_directory, "run-1"),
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
      join(f.w.worktree, f.w.record_directory, "run-2"),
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
        status: "succeeded",
        output_directory: join(f.w.worktree, f.w.record_directory, "run-99"),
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
      join(f.w.worktree, f.w.record_directory, "run-100"),
    );
  });

  it("rejects an evidence-free pass before persisting approval or permitting execution", async () => {
    const f = await serviceFixture();
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.candidate(f.w.worker_id);
    await expect(
      f.service.acceptReview(
        f.w.worker_id,
        {
          candidate_commit: candidate.commit,
          code_hash: candidate.code_hash,
          verdict: "pass",
          feedback: "It looks correct",
          evidence: [],
          session: null,
        },
        "invalid-pass",
      ),
    ).rejects.toThrow("evidence");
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
    await passReview(f, "grounded-pass");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  });

  it("records late execution evidence without reopening a terminal Worker", async () => {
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
    f.service.updateWorker(f.w.worker_id, {
      status: "failed",
      error: "Runner failed",
    });
    await f.service.finishEvaluation(
      e.evaluation_id,
      1,
      "experiment ended",
      "late-finish",
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "failed",
    );
  });

  it("lets the final accepted Worker finish after the assignment budget pauses admission", async () => {
    const f = await serviceFixture(1);
    expect(f.w.branch).toBe("evo-" + f.w.worker_id);
    expect(git(f.w.worktree, "symbolic-ref", "--short", "HEAD")).toBe(
      f.w.branch,
    );
    expect(f.service.research().status).toBe("pausing");
    const e = await successfulExecution(f);
    const report = f.w.record_directory + "/report.md";
    await writeFile(
      join(f.w.worktree, report),
      "Completed full run; consider a follow-up.",
    );
    git(f.w.worktree, "add", f.w.record_directory);
    await writeFile(
      join(f.w.worktree, f.w.record_directory, "result.json"),
      JSON.stringify({
        primary: { loss: 0 },
        auxiliary: { observation: ["stable", true] },
        selected_runs: [1],
      }),
    );
    git(f.w.worktree, "add", f.w.record_directory);
    git(f.w.worktree, "commit", "--quiet", "-m", "results");
    const session = {
      path: "/native/worker.jsonl",
      session_id: "native",
      leaf_id: "last",
      branch_hash: "0".repeat(64),
    };
    const resultPath = join(f.w.worktree, f.w.record_directory, "result.json");
    const validResult = await readFile(resultPath, "utf8");
    await writeFile(resultPath, validResult.replace('"loss":0', '"loss":9'));
    git(f.w.worktree, "add", f.w.record_directory);
    git(
      f.w.worktree,
      "commit",
      "--quiet",
      "-m",
      "invalid result for validation",
    );
    await expect(
      f.service.complete(f.w.worker_id, session, "complete-1"),
    ).rejects.toThrow("must equal the mean");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    await writeFile(resultPath, validResult);
    git(f.w.worktree, "add", f.w.record_directory);
    git(f.w.worktree, "commit", "--quiet", "-m", "correct final result");
    expect(
      (await f.service.complete(f.w.worker_id, session, "complete-1")).result,
    ).toBe(report);
    const closed = f.service.closeWorker(f.w.worker_id, session, "closed-1");
    const result = f.db.worker(f.s.research_id, f.w.worker_id);
    expect(result.status).toBe("completed");
    expect(result.completed_seq).toBe(closed.seq);
    expect(f.service.research().status).toBe("paused");
    expect(f.service.frontier().map((w) => w.worker_id)).toEqual([
      f.w.worker_id,
    ]);
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "succeeded",
    );
    expect(() => f.service.resume()).toThrow("Increase or remove");
  });
  it("treats max_workers as temporary capacity and applies each configured limit independently", async () => {
    const f = await serviceFixture();
    f.db.mutate(f.s.research_id, "limit", (m) => {
      m.research.limits.max_workers = 1;
    });
    await expect(
      f.service.launch(
        null,
        f.assignment,
        { ...f.source, state_seq: f.service.research().state_seq },
        "launch-2",
        f.actor,
      ),
    ).rejects.toThrow("capacity");
    expect(f.service.research().status).toBe("running");
    f.service.updateWorker(f.w.worker_id, { status: "failed" });
    const next = await f.service.launch(
      null,
      f.assignment,
      { ...f.source, state_seq: f.service.research().state_seq },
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
      f.source,
      "launch-1",
      f.actor,
    );
    expect(retry.duplicate).toBe(true);
    expect(retry.result.worker_id).toBe(f.w.worker_id);
    expect(f.service.research().accepted_proposals).toBe(1);
  });
  it("cannot use an older pass after a newer rejection of the same code", async () => {
    const f = await serviceFixture();
    await passReview(f);
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.candidate(f.w.worker_id);
    await f.service.acceptReview(
      f.w.worker_id,
      {
        candidate_commit: candidate.commit,
        code_hash: candidate.code_hash,
        verdict: "repair_required",
        feedback: "Missing detail",
        evidence: [],
        session: null,
      },
      "review-2",
    );
    await expect(
      f.service.beginEvaluation(f.w.worker_id, "node src/model.js", "run-1"),
    ).rejects.toThrow("review");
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
  it("pauses admission immediately on the wall deadline while retaining accepted Workers", async () => {
    const f = await serviceFixture();
    f.db.mutate(f.s.research_id, "deadline", (m) => {
      m.research.limits.max_walltime = 0.001;
      m.research.created_at = Date.now() - 1000;
    });
    await expect(
      f.service.launch(null, f.assignment, f.source, "new", f.actor),
    ).rejects.toThrow("paused");
    expect(f.service.research().pause_reason).toBe("budget");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(
      f.db
        .messages(f.s.research_id)
        .some((m) => m.kind === "pause" && m.role === "researcher"),
    ).toBe(true);
  });
  it("rejects non-finite auxiliary JSON numbers", async () => {
    const f = await serviceFixture();
    expect(() =>
      readMetrics(
        '{"primary":{"loss":0},"auxiliary":{"observation":{"overflow":1e999}}}',
        f.s,
      ),
    ).toThrow("finite JSON");
  });
});

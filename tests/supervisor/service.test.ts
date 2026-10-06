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
import { createWorktree, head } from "../../src/git.js";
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
it.each([null, "user", "budget"] as const)(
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
    service.checkDeadline();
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
  service.updateWorker(w.worker_id, { status: "running" });
  return { root, repo, db, s, service, actor, w, source, assignment };
}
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
  const candidate = await f.service.candidate(f.w.worker_id);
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
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toEqual([]);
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
  f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.candidate(f.w.worker_id);
  return acceptReview(
    f,
    f.w.worker_id,
    {
      candidate_commit: candidate.commit,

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
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.candidate(f.w.worker_id);
    await acceptReview(
      f,
      f.w.worker_id,
      {
        candidate_commit: candidate.commit,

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
  await f.service.finishEvaluation(e.evaluation_id, 0, null, "finish-1");
  return e;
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
    });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");

    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "preserve failed run");
    await writeFile(
      join(f.w.worktree_path, "src/model.js"),
      'console.log("repaired");\n',
    );
    git(f.w.worktree_path, "add", "src/model.js");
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
    expect(retry.candidate_commit).not.toBe(failed.candidate_commit);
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
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(
      f.w.worktree_path,
      "commit",
      "--quiet",
      "-m",
      "record recovered result",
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
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.candidate(f.w.worker_id);
    await expect(
      acceptReview(
        f,
        f.w.worker_id,
        {
          candidate_commit: candidate.commit,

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
        candidate_commit: candidate.commit,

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
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "failed",
    );
  });

  it("lets the final accepted Worker finish after the assignment budget pauses admission", async () => {
    const f = await serviceFixture(1);
    expect(f.w.branch).toBe("evo-" + f.w.worker_id);
    expect(git(f.w.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
      f.w.branch,
    );
    expect(f.service.research().status).toBe("pausing");
    const e = await successfulExecution(f);
    const report = experimentRelativePath(f.w) + "/report.md";
    const reportText = "Completed full run; consider a follow-up.";
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "--quiet", "-m", "results");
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
    expect(f.service.research().status).toBe("paused");
    expect(f.service.frontier().map((w) => w.worker_id)).toEqual([
      f.w.worker_id,
    ]);
    expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
      "succeeded",
    );
    expect(() => f.service.resume()).toThrow("Increase or remove");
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
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "save run evidence");
    const source = join(f.w.worktree_path, "src/model.js");
    const original = await readFile(source, "utf8");
    const candidate = f.service.candidate.bind(f.service);
    let checks = 0;
    const spy = vi
      .spyOn(f.service, "candidate")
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

  it("reuses committed completion records after a database rollback and delivers one result notice", async () => {
    const f = await serviceFixture();
    const session = {
      file_path: "/native/worker.jsonl",
      session_id: "worker",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    };
    await successfulExecution(f);
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "save run evidence");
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
    const generated = JSON.parse(
      await readFile(join(f.w.experiment_path, "result.json"), "utf8"),
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    expect(
      f.db
        .events(f.s.research_id, 0)
        .filter((event) => event.type === "result_recorded"),
    ).toHaveLength(0);
    expect((await complete()).result).toMatchObject({
      final_commit: savedCommit,
      result: generated,
    });
    expect(await head(f.w.worktree_path)).toBe(savedCommit);
    expect((await complete()).duplicate).toBe(true);
    expect(
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
    ).toHaveLength(0);
    f.service.closeWorker(f.w.worker_id, session, "close-retry");
    f.service.closeWorker(f.w.worker_id, session, "close-retry");
    expect(
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
    ).toHaveLength(1);
    expect(
      f.db
        .events(f.s.research_id, 0)
        .filter((event) => event.type === "result_recorded"),
    ).toHaveLength(1);
  });

  it("returns an actionable report-writing error and notifies the Researcher only after repaired completion", async () => {
    const f = await serviceFixture();
    await successfulExecution(f);
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "--quiet", "-m", "result evidence");
    const reportPath = join(
      f.w.worktree_path,
      experimentRelativePath(f.w),
      "report.md",
    );
    await mkdir(reportPath);
    const session = {
      file_path: "/native/worker.jsonl",
      session_id: "native",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    };
    const notices = () =>
      f.db.messages(f.s.research_id).filter((m) => m.kind === "result");
    await expect(
      f.service.complete(
        f.w.worker_id,
        "# Measured result",
        session,
        "retry-report",
        "completed",
      ),
    ).rejects.toThrow(
      "resolve the cause, then retry complete_worker({status, report})",
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
    expect(notices()).toHaveLength(0);
    await rm(reportPath, { recursive: true });
    // Simulate partially staged framework records from a failed commit.
    await writeFile(reportPath, "partial report");
    await writeFile(
      join(f.w.experiment_path, "result.json"),
      "{broken aggregate",
    );
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    await f.service.complete(
      f.w.worker_id,
      "# Measured result",
      session,
      "retry-report",
      "completed",
    );
    expect(notices()).toHaveLength(0);
    f.service.closeWorker(f.w.worker_id, session, "close-repaired");
    expect(notices()).toHaveLength(1);
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "completed",
    );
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
    f.service.updateWorker(f.w.worker_id, { status: "failed" });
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
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.candidate(f.w.worker_id);
    await acceptReview(
      f,
      f.w.worker_id,
      {
        candidate_commit: candidate.commit,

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
  it("pauses admission immediately on the wall deadline while retaining accepted Workers", async () => {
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
        { task: researchTask(f.s) },
      ),
    ).toThrow("finite JSON");
  });
});

it("inherits the parent's fixed delivery commit and keeps null dispatch on the imported baseline", async () => {
  const f = await serviceFixture();
  const completed = git(f.w.worktree_path, "rev-parse", "HEAD");
  f.service.updateWorker(f.w.worker_id, {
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
  expect(f.db.getResearch(f.s.research_id).researcher_status).toBe(
    "refresh_pending",
  );
  expect(f.db.messages(f.s.research_id, true)).toHaveLength(0);
  expect(f.db.metadata("researcher_context:" + f.s.research_id)).toEqual({
    request_id: "refresh-1",
    kind: "refresh",
    source: null,
  });
  const replay = await f.service.refresh(handoff, "refresh-1", f.actor);
  expect(replay.result).toEqual(first.result);
  f.db.mutate(f.s.research_id, "next_researcher", (m) => {
    m.research.researcher_refresh_count++;
    m.research.researcher_status = "running";
  });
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

it("queues a Worker result during refresh for the next Researcher without waiting for the Worker", async () => {
  const f = await serviceFixture();
  await successfulExecution(f);
  const before = f.db.worker(f.s.research_id, f.w.worker_id);
  await f.service.refresh(
    "# Continue the current research",
    "refresh-while-running",
    f.actor,
  );
  expect(f.service.research().researcher_status).toBe("refresh_pending");
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toEqual(before);
  expect(before.status).toBe("running");

  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "--quiet", "-m", "result during refresh");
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
  expect(f.service.research().researcher_status).toBe("refresh_pending");
  const notice = f.db
    .messages(f.s.research_id, true)
    .find((m) => m.kind === "result")!;
  expect(notice).toMatchObject({
    worker_id: f.w.worker_id,
    mode: "queue",
    acknowledged_at: null,
  });

  f.db.mutate(f.s.research_id, "next_researcher", (m) => {
    m.research.researcher_refresh_count++;
    m.research.researcher_status = "running";
  });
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
    { commit: result.candidate_commit },
    requestId,
    "reviewer-" + requestId,
  );
  return f.service.acceptReview(workerId, result, requestId, requestId);
}

it("requires explicit approval of the exact current commit before each formal experiment", async () => {
  const f = await serviceFixture();
  const start = (key: string) =>
    f.service.beginEvaluation(f.w.worker_id, "node src/model.js", key);
  await expect(start("unreviewed")).rejects.toThrow("Reviewer approval");
  const candidate = await f.service.candidate(f.w.worker_id);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      candidate_commit: candidate.commit,
      decision: "changes_requested",
      feedback:
        "The Markdown says approved, but the structured decision requires fixes.",
      session: null,
    },
    "changes",
  );
  await expect(start("rejected")).rejects.toThrow("Reviewer approval");
  await passReview(f, "approved");
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// changed after approval\n",
  );
  await expect(start("dirty")).rejects.toThrow("Commit implementation");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "new version");
  await expect(start("new-commit")).rejects.toThrow("Reviewer approval");
  await expect(start("new-commit-files")).rejects.toThrow("src/model.js");
  await passReview(f, "new-approval");
  const admitted = await start("approved-version");
  expect(admitted.result.candidate_commit).toBe(await head(f.w.worktree_path));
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
  return run;
}

it("runs multiple repetitions at the approved HEAD with LFS artifacts, then commits once and completes", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\n",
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
  ).rejects.toThrow("Metrics changed after execution");
  await writeFile(
    join(first.output_directory, "metrics.json"),
    originalMetrics,
  );
  const second = await measuredRun(f, "repetition-2", 3);
  expect(first.candidate_commit).toBe(approved);
  expect(second.candidate_commit).toBe(approved);
  expect(await head(f.w.worktree_path)).toBe(approved);
  expect(f.db.reviews(f.s.research_id)[0]?.run_boundary).toBe(0);
  await expect(f.service.candidate(f.w.worker_id)).rejects.toThrow(
    "checkpoint.pt",
  );
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await expect(
    f.service.complete(
      f.w.worker_id,
      "# Report",
      session,
      "too-early",
      "completed",
    ),
  ).rejects.toThrow("checkpoint.pt");
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "preserve all measured evidence");
  expect(
    git(
      f.w.worktree_path,
      "show",
      "HEAD:" + experimentRelativePath(f.w) + "/run-1/checkpoint.pt",
    ),
  ).toContain("version https://git-lfs.github.com/spec/v1");
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "after-evidence-commit",
    ),
  ).rejects.toThrow("Reviewer approval");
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

it("uses the review run boundary, rejects invented directories and protects previously committed runs", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "first-version");
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(
    f.w.worktree_path,
    "commit",
    "-qm",
    "preserve unsatisfactory run separately",
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// revised implementation\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "revise implementation");
  await passReview(f, "revision-review");
  expect(f.db.reviews(f.s.research_id).at(-1)?.run_boundary).toBe(1);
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
  await expect(f.service.candidate(f.w.worker_id)).rejects.toThrow(
    "Previously saved run files changed",
  );
});

it("rejects source edits at experiment finish and lists every unexpected file", async () => {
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
    0,
    null,
    "changed-run-finished",
  );
  expect(finished.result.status).toBe("failed");
  expect(finished.result.error).toContain("src/model.js");
  expect(finished.result.error).toContain("unexpected.txt");
  expect(finished.result.error).not.toContain("checkpoint.pt");
});

const deliverySession = {
  file_path: "/native/worker.jsonl",
  session_id: "worker",
  leaf_id: "last",
  last_entry_id: "last",
  branch_hash: "0".repeat(64),
};

it("reuses an older approval with preserved evidence and aggregates the returned implementation", async () => {
  const f = await serviceFixture();
  await passReview(f, "original-approval");
  const first = await measuredRun(f, "original-run", 1);
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save original evidence");
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// other version\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "other version");
  await passReview(f, "other-approval");
  await measuredRun(f, "other-run", 9);
  git(f.w.worktree_path, "reset", "--mixed", first.candidate_commit);
  git(f.w.worktree_path, "restore", "src/model.js");
  // No new review: run-1 is now untracked, but must match the saved evidence.
  await writeFile(join(first.output_directory, "checkpoint.pt"), "changed");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "tampered-return"),
  ).rejects.toThrow("Previously saved run files changed");
  await writeFile(
    join(first.output_directory, "checkpoint.pt"),
    "checkpoint payload\n",
  );
  const third = await measuredRun(f, "returned-run", 3);
  expect(third.candidate_commit).toBe(first.candidate_commit);
  expect(f.db.reviews(f.s.research_id)).toHaveLength(2);
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "preserve all evidence after return");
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

it("combines runs across approved evidence commits and respects a later rejection", async () => {
  const f = await serviceFixture();
  await passReview(f, "initial-approval");
  await measuredRun(f, "first-evidence-run", 1);
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save first evidence");
  await passReview(f, "evidence-approval");
  await measuredRun(f, "second-evidence-run", 3);
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save second evidence");
  const commit = await head(f.w.worktree_path);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      candidate_commit: commit,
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
  ).rejects.toThrow("Reviewer approval");
  await passReview(f, "delivery-approved");
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Verified report",
    deliverySession,
    "verified-completion",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [1, 2],
    primary: { loss: 2 },
  });
});

it.each(["completed", "abandoned"] as const)(
  "protects previously reviewed artifacts when closing as %s",
  async (status) => {
    const f = await serviceFixture();
    await passReview(f, "artifact-approval");
    const run = await measuredRun(f, "artifact-run");
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "save evidence");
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
    ).rejects.toThrow("Previously saved run files changed");
  },
);

it("retains a prior approval when a later review fails without a decision", async () => {
  const f = await serviceFixture();
  await passReview(f, "usable-approval");
  const candidate = await f.service.candidate(f.w.worker_id);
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
  f.service.updateWorker(f.w.worker_id, { status: "running" });
  const run = await measuredRun(f, "after-review-error");
  expect(run.candidate_commit).toBe(candidate.commit);
});

it("verifies retained LFS evidence when returning to an approved commit", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(f.w.worktree_path, "commit", "-qm", "configure LFS");
  await passReview(f, "lfs-original");
  const first = await measuredRun(f, "lfs-first");
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save LFS evidence");
  await passReview(f, "lfs-saved");
  git(f.w.worktree_path, "reset", "--mixed", first.candidate_commit);
  const second = await measuredRun(f, "lfs-return");
  expect(second.candidate_commit).toBe(first.candidate_commit);
});

import { resolve } from "node:path";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { readArtifact } from "../../src/server/artifacts.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { hash } from "../../src/util.js";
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
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

import { ResearchService } from "../../src/supervisor/service.js";

import type { Evaluation } from "../../src/protocol/index.js";
function evaluation(s: Research, w: Worker, evaluationId: string): Evaluation {
  return {
    evaluation_id: evaluationId,
    research_id: s.research_id,
    worker_id: w.worker_id,
    run_number: 1,
    output_directory: join(w.worktree_path, experimentRelativePath(w), "run-1"),
    candidate_commit: s.baseline.commit,

    command: "node src/model.js",
    status: "starting",
    created_at: Date.now(),
    finished_at: null,
    pid: null,
    process_start_identity: null,
    exit_code: null,
    metrics: null,
    log_path: "/unused/log",

    error: null,
  };
}
describe("execution log access", () => {
  async function logFixture() {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const w = worker(s),
      e = evaluation(s, w, "run");
    db.mutate(s.research_id, "execution", (m) => {
      db.saveWorker(m, w);
      db.saveEvaluation(m, e);
    });
    e.log_path = join(root, "execution.log");
    db.mutate(s.research_id, "log_path", (m) => db.saveEvaluation(m, e));
    const service = new ResearchService(
      db,
      s.research_id,
      async () => "exited",
    );
    service.evaluationProcess(e.evaluation_id, 12345, "process-start");
    return { root, db, s, e, service };
  }
  it("reads growing live logs without writing history and hides unfinished historical output", async () => {
    const f = await logFixture();
    const seq = f.service.research().state_version;
    const read = (historical?: number) =>
      readArtifact(f.db, f.s.research_id, {
        workerId: f.e.worker_id,
        seq: historical,
        kind: "log",
        evaluationId: f.e.evaluation_id,
      });
    await writeFile(f.e.log_path, "first\n");
    expect(await read()).toBe("first\n");
    await writeFile(f.e.log_path, "first\nsecond\n");
    expect(await read()).toBe("first\nsecond\n");
    expect(f.service.research().state_version).toBe(seq);
    await expect(read(seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "exit 1",
      "finish",
    );
    expect(done.result.finished_at).toEqual(expect.any(Number));
    expect(await read(done.seq)).toBe("first\nsecond\n");
    await expect(read(seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    expect(done.result).not.toHaveProperty("log_bytes");
  });
  it("records a failed run even when startup produced no log file", async () => {
    const f = await logFixture();
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "startup failed",
      "finish",
    );
    expect(done.result.status).toBe("failed");
    expect(done.result.error).toContain("startup failed");
    await expect(
      readArtifact(f.db, f.s.research_id, {
        workerId: f.e.worker_id,
        seq: done.seq,
        kind: "log",
        evaluationId: f.e.evaluation_id,
      }),
    ).rejects.toThrow("No execution log is available");
  });
});

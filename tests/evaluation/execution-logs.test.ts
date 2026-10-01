import { resolve } from "node:path";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import * as fileSystem from "node:fs/promises";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});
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
  vi.mocked(fileSystem.stat).mockRestore();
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
    api_address: null,
    instance_id: null,
    process_id: null,
    process_start_identity: null,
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
    runner_token: "test",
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
    ended_at: null,
    pid: null,
    process_start: null,
    exit_code: null,
    metrics: null,
    log_path: "/unused/log",
    error: null,
  };
}
describe("execution log boundaries", () => {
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
  it("seals a short run at completion and never rescans its finished log", async () => {
    const f = await logFixture();
    await writeFile(f.e.log_path, "last output\n");
    const before = f.db.getResearch(f.s.research_id).state_version;
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "exit 1",
      "finish",
    );
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", before),
    ).toBeUndefined();
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", done.seq)?.bytes,
    ).toBe(12);
    await writeFile(f.e.log_path, "unrelated later modification");
    vi.mocked(fileSystem.stat).mockClear();
    await f.service.captureLogs();
    await f.service.captureLogs(true);
    expect(fileSystem.stat).not.toHaveBeenCalled();
    expect(f.db.getResearch(f.s.research_id).state_version).toBe(done.seq);
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", done.seq)?.bytes,
    ).toBe(12);
  });
  it("reports archival failures instead of treating them as completed log capture", async () => {
    const f = await logFixture();
    await writeFile(f.e.log_path, "tail");
    const watermark = vi
      .spyOn(f.db, "recordExecutionLogBoundary")
      .mockImplementation(() => {
        throw new Error("database write failed");
      });
    await expect(f.service.captureLogs(true)).rejects.toThrow(
      "database write failed",
    );
    watermark.mockRestore();
    vi.mocked(fileSystem.stat).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    await expect(f.service.captureLogs(true)).rejects.toThrow("denied");
    await f.service.captureLogs(true);
    expect(
      f.db.executionLogBoundary(
        f.s.research_id,
        "run",
        f.db.getResearch(f.s.research_id).state_version,
      )?.bytes,
    ).toBe(4);
  });
  it("watches unfinished logs and restores a missing finished boundary once on recovery", async () => {
    const f = await logFixture();
    await writeFile(f.e.log_path, "partial");
    await f.service.captureLogs();
    const before = f.db.getResearch(f.s.research_id).state_version;
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", before)?.bytes,
    ).toBe(7);
    await writeFile(f.e.log_path, "partial and tail");
    await f.service.captureLogs();
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", before)?.bytes,
    ).toBe(7);
    expect(
      f.db.executionLogBoundary(
        f.s.research_id,
        "run",
        f.db.getResearch(f.s.research_id).state_version,
      )?.bytes,
    ).toBe(16);
    const recovered = {
      ...f.e,
      evaluation_id: "recovered",
      status: "failed" as const,
    };
    f.db.mutate(f.s.research_id, "recovered_fixture", (m) =>
      f.db.saveEvaluation(m, recovered),
    );
    await f.service.captureLogs();
    expect(
      f.db.executionLogBoundary(
        f.s.research_id,
        "recovered",
        f.db.getResearch(f.s.research_id).state_version,
      ),
    ).toBeUndefined();
    await f.service.captureLogs(true);
    expect(
      f.db.executionLogBoundary(
        f.s.research_id,
        "recovered",
        f.db.getResearch(f.s.research_id).state_version,
      )?.bytes,
    ).toBe(16);
  });
  it("does not let an in-flight scan replace the final log boundary", async () => {
    const f = await logFixture();
    await writeFile(f.e.log_path, "partial");
    const oldStat = await fileSystem.stat(f.e.log_path);
    let release!: () => void;
    vi.mocked(fileSystem.stat).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(oldStat);
        }),
    );
    const scan = f.service.captureLogs();
    await writeFile(f.e.log_path, "partial and tail");
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "exit 1",
      "finish",
    );
    release();
    await scan;
    expect(
      f.db.executionLogBoundary(f.s.research_id, "run", done.seq)?.bytes,
    ).toBe(16);
    expect(
      f.db.executionLogBoundary(
        f.s.research_id,
        "run",
        f.db.getResearch(f.s.research_id).state_version,
      )?.bytes,
    ).toBe(16);
  });
  it("records a final log failure after confirmed exit", async () => {
    const f = await logFixture();
    vi.mocked(fileSystem.stat).mockRejectedValueOnce(
      Object.assign(new Error("denied"), { code: "EACCES" }),
    );
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "shell failed",
      "finish",
    );
    expect(done.result.status).toBe("failed");
    expect(done.result.error).toContain(
      "Cannot record final log boundary: denied",
    );
    expect(done.result.error).toContain("shell failed");
  });
});

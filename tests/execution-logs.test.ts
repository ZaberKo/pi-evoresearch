import * as fileSystem from "node:fs/promises";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat) };
});
import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
    max_repairs: null,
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
    repair_count: 0,
    error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

import { ResearchService } from "../src/supervisor/service.js";

import type { Evaluation } from "../src/protocol/index.js";
function evaluation(s: Research, w: Worker, evaluationId: string): Evaluation {
  return {
    evaluation_id: evaluationId,
    research_id: s.research_id,
    worker_id: w.worker_id,
    run_number: 1,
    output_directory: join(w.worktree, w.record_directory, "run-1"),
    candidate_commit: s.task.base_commit,
    code_hash: "code",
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
    const before = f.db.getResearch(f.s.research_id).state_seq;
    const done = await f.service.finishEvaluation(
      f.e.evaluation_id,
      1,
      "exit 1",
      "finish",
    );
    expect(
      f.db.watermarkedSession(f.s.research_id, "log:run", before),
    ).toBeUndefined();
    expect(
      f.db.watermarkedSession(f.s.research_id, "log:run", done.seq)?.bytes,
    ).toBe(12);
    await writeFile(f.e.log_path, "unrelated later modification");
    vi.mocked(fileSystem.stat).mockClear();
    await f.service.captureLogs();
    await f.service.captureLogs(true);
    expect(fileSystem.stat).not.toHaveBeenCalled();
    expect(f.db.getResearch(f.s.research_id).state_seq).toBe(done.seq);
    expect(
      f.db.watermarkedSession(f.s.research_id, "log:run", done.seq)?.bytes,
    ).toBe(12);
  });
  it("watches unfinished logs and restores a missing finished boundary once on recovery", async () => {
    const f = await logFixture();
    await writeFile(f.e.log_path, "partial");
    await f.service.captureLogs();
    const before = f.db.getResearch(f.s.research_id).state_seq;
    expect(
      f.db.watermarkedSession(f.s.research_id, "log:run", before)?.bytes,
    ).toBe(7);
    await writeFile(f.e.log_path, "partial and tail");
    await f.service.captureLogs();
    expect(
      f.db.watermarkedSession(f.s.research_id, "log:run", before)?.bytes,
    ).toBe(7);
    expect(
      f.db.watermarkedSession(
        f.s.research_id,
        "log:run",
        f.db.getResearch(f.s.research_id).state_seq,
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
      f.db.watermarkedSession(
        f.s.research_id,
        "log:recovered",
        f.db.getResearch(f.s.research_id).state_seq,
      ),
    ).toBeUndefined();
    await f.service.captureLogs(true);
    expect(
      f.db.watermarkedSession(
        f.s.research_id,
        "log:recovered",
        f.db.getResearch(f.s.research_id).state_seq,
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
      f.db.watermarkedSession(f.s.research_id, "log:run", done.seq)?.bytes,
    ).toBe(16);
    expect(
      f.db.watermarkedSession(
        f.s.research_id,
        "log:run",
        f.db.getResearch(f.s.research_id).state_seq,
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

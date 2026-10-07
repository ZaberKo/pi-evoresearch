import { archiveRunOutputs } from "../../src/evaluation/run-archive.js";
import { git, head } from "../../src/git.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { readArtifact } from "../../src/server/artifacts.js";
import { Store } from "../../src/store/index.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { baselineFixture } from "../support/baseline.js";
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
    code_commit: s.baseline.commit,
    output_commit: null,
    archive_error: null,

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
    const w = worker(s);
    w.worktree_path = root;
    w.experiment_path = join(root, "evo-" + w.worker_id);
    w.assignment.file_path = join(w.experiment_path, "assignment.md");
    const e = evaluation(s, w, "run");
    await mkdir(w.experiment_path, { recursive: true });
    await git(w.worktree_path, ["init", "--quiet", "-b", w.branch]);
    await git(w.worktree_path, [
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    await git(w.worktree_path, ["config", "user.name", "Test"]);
    await writeFile(w.assignment.file_path, w.assignment.content);
    await git(w.worktree_path, ["add", w.assignment.file_path]);
    await git(w.worktree_path, ["commit", "-qm", "assignment"]);
    e.code_commit = await head(w.worktree_path);
    await mkdir(e.output_directory);
    db.mutate(s.research_id, "execution", (m) => {
      db.saveWorker(m, w);
      db.saveEvaluation(m, e);
    });
    e.log_path = join(e.output_directory, "execution.log");
    db.mutate(s.research_id, "log_path", (m) => db.saveEvaluation(m, e));
    const service = new ResearchService(db, s.research_id, {
      inspectProcess: async () => "exited",
    });
    service.evaluationProcess(e.evaluation_id, 12345, "process-start");
    return { root, db, s, w, e, service };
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
    expect(done.result.output_commit).toBeNull();
    await expect(read(done.seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    await writeFile(f.e.log_path, "later filesystem contents\n");
    expect(await read()).toBe("later filesystem contents\n");
    await expect(read(done.seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    await rm(f.e.output_directory, { recursive: true });
    await expect(read()).rejects.toThrow("No execution log is available");
    await expect(read(seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    expect(done.result).not.toHaveProperty("log_bytes");
  });
  it.each(["succeeded", "failed"] as const)(
    "reads automatically saved %s logs after file changes and clean reset",
    async (status) => {
      const f = await logFixture();
      await writeFile(f.e.log_path, "saved log\n");
      const outputCommit = await archiveRunOutputs(f.w, f.e, f.e.code_commit);
      const done = f.db.mutate(f.s.research_id, "saved-run", (m) => {
        f.db.saveEvaluation(m, {
          ...f.e,
          status,
          exit_code: status === "succeeded" ? 0 : 1,
          finished_at: Date.now(),
          output_commit: outputCommit,
        });
      });
      const read = () =>
        readArtifact(f.db, f.s.research_id, {
          workerId: f.e.worker_id,
          seq: done.seq,
          kind: "log",
          evaluationId: f.e.evaluation_id,
        });
      await writeFile(f.e.log_path, "later file contents\n");
      expect(await read()).toBe("saved log\n");
      await git(f.w.worktree_path, ["reset", "--hard", f.e.code_commit]);
      expect(await read()).toBe("saved log\n");
    },
  );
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
    ).rejects.toThrow("not saved for this historical point");
    await expect(
      readArtifact(f.db, f.s.research_id, {
        workerId: f.e.worker_id,
        kind: "log",
        evaluationId: f.e.evaluation_id,
      }),
    ).rejects.toThrow("No execution log is available");
  });
});

import { expect, it } from "vitest";
import { writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { httpFixture as fixture } from "../support/http-server.js";
import { readArtifact } from "../../src/server/artifacts.js";
import type { Worker, Evaluation } from "../../src/protocol/index.js";

function artifactWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<Worker> = {},
): Worker {
  const experiment = join(f.root, "evo-worker");
  return {
    worker_id: "worker",
    research_id: f.service.researchId,
    parent_worker_id: null,
    parent_commit: f.service.research().baseline.commit,
    status: "completed",
    description: "Artifact fixture",
    assignment: {
      file_path: join(experiment, "assignment.md"),
      content: "Original assignment",
    },
    worktree_path: f.root,
    branch: "evo-worker",
    experiment_path: experiment,
    created_at: 1,
    finished_at: 2,
    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
    runner_token: "private",
    ...overrides,
  };
}

function repository(root: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  return git;
}

it("serves a committed diff without executing Git text-conversion programs", async () => {
  const f = await fixture();
  const git = repository(f.root);
  writeFileSync(join(f.root, ".gitattributes"), "*.txt diff=audit\n");
  writeFileSync(join(f.root, "code.txt"), "before\n");
  git("add", ".gitattributes", "code.txt");
  git("commit", "-qm", "seed");
  const parent = git("rev-parse", "HEAD");
  writeFileSync(join(f.root, "code.txt"), "after\n");
  git("add", "code.txt");
  git("commit", "-qm", "candidate");
  const commit = git("rev-parse", "HEAD");
  const converter = join(f.root, "converter.sh");
  writeFileSync(
    converter,
    '#!/bin/sh\ntouch "' + join(f.root, "converter-ran") + '"\ncat "$1"\n',
    { mode: 0o755 },
  );
  git("config", "diff.audit.textconv", converter);
  f.store.mutate(f.service.researchId, "worker", (m) =>
    f.store.saveWorker(
      m,
      artifactWorker(f, {
        parent_commit: parent,
        status: "reviewing",
        candidate_commit: commit,
        finished_at: null,
      }),
    ),
  );
  const response = await fetch(
    f.server.address + "/api/artifact?worker=worker&kind=diff",
    { headers: f.headers },
  );
  expect(response.status).toBe(200);
  expect((await response.json()).text).toContain("+after");
  expect(existsSync(join(f.root, "converter-ran"))).toBe(false);
});

it("reads submitted report and result from their recorded commit instead of later working files", async () => {
  const f = await fixture();
  const git = repository(f.root);
  const experiment = join(f.root, "evo-worker");
  mkdirSync(experiment);
  const result = { primary: { loss: 0.25 }, auxiliary: {}, selected_runs: [1] };
  writeFileSync(join(experiment, "report.md"), "Committed report");
  writeFileSync(join(experiment, "result.json"), JSON.stringify(result));
  git("add", "evo-worker");
  git("commit", "-qm", "submitted evidence");
  const commit = git("rev-parse", "HEAD");
  const worker = artifactWorker(f, {
    final_commit: commit,
    result,
    report: {
      file_path: join(experiment, "report.md"),
      content: "Committed report",
    },
  });
  f.store.mutate(f.service.researchId, "completed", (m) =>
    f.store.saveWorker(m, worker),
  );
  const recorded = f.service.research().state_version;
  writeFileSync(join(experiment, "report.md"), "Uncommitted future report");
  writeFileSync(join(experiment, "result.json"), '{"future":true}');
  const read = (kind: string, seq?: number) =>
    readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      seq,
      kind,
      evaluationId: null,
    });
  expect(await read("report", recorded)).toBe("Committed report");
  expect(JSON.parse(await read("result", recorded))).toEqual(result);
  f.store.mutate(f.service.researchId, "abandoned", (m) =>
    f.store.saveWorker(m, { ...worker, status: "abandoned", result: null }),
  );
  await expect(read("result")).rejects.toThrow("no submitted measured result");
  expect(JSON.parse(await read("result", recorded))).toEqual(result);
});

it("returns the tail of a large recorded execution log without partial lines or later bytes", async () => {
  const f = await fixture();
  const worker = artifactWorker(f, { status: "evaluating", finished_at: null });
  const path = join(f.root, "execution.log");
  const recorded = "x".repeat(1024 * 1024) + "\nLast recorded line 中文\n";
  writeFileSync(path, recorded);
  const evaluation: Evaluation = {
    evaluation_id: "large-log",
    research_id: f.service.researchId,
    worker_id: worker.worker_id,
    run_number: 1,
    output_directory: join(worker.experiment_path, "run-1"),
    candidate_commit: worker.parent_commit,
    command: "evaluate",
    status: "succeeded",
    created_at: 1,
    ended_at: 2,
    pid: null,
    process_start: null,
    exit_code: 0,
    metrics: null,
    log_path: path,
    error: null,
  };
  f.store.mutate(f.service.researchId, "execution", (m) => {
    f.store.saveWorker(m, worker);
    f.store.saveEvaluation(m, evaluation);
    f.store.recordExecutionLogBoundary(
      f.service.researchId,
      evaluation.evaluation_id,
      m.research.state_version + 1,
      path,
      Buffer.byteLength(recorded),
    );
  });
  appendFileSync(path, "Future unrecorded output\n");
  expect(
    await readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      kind: "log",
      evaluationId: evaluation.evaluation_id,
    }),
  ).toBe("Last recorded line 中文\n");
});

it("selects an old execution log without exposing another Worker or a future run", async () => {
  const { root, store, service, server, headers } = await fixture();
  const worker = {
    worker_id: "worker-a",
    research_id: service.researchId,
    parent_worker_id: null,
    status: "evaluating",
    created_at: 1,
    finished_at: null,
  } as import("../../src/protocol/index.js").Worker;
  store.mutate(service.researchId, "worker_changed", (m) =>
    store.saveWorker(m, worker),
  );
  const add = (
    evaluation_id: string,
    worker_id: string,
    run_number: number,
    text: string,
  ) => {
    const path = join(root, evaluation_id + ".log");
    writeFileSync(path, text);
    const evaluation = {
      evaluation_id,
      research_id: service.researchId,
      worker_id,
      run_number,
      log_path: path,
      status: "succeeded",
      created_at: run_number,
    } as import("../../src/protocol/index.js").Evaluation;
    store.mutate(service.researchId, "evaluation_changed", (m) => {
      store.saveEvaluation(m, evaluation);
      store.recordExecutionLogBoundary(
        service.researchId,
        evaluation_id,
        m.research.state_version + 1,
        path,
        Buffer.byteLength(text),
      );
    });
    return service.research().state_version;
  };
  const first = add("first", "worker-a", 1, "FIRST RUN");
  const second = add("second", "worker-a", 2, "SECOND RUN");
  store.mutate(service.researchId, "worker_changed", (m) =>
    store.saveWorker(m, { ...worker, worker_id: "worker-b" }),
  );
  add("foreign", "worker-b", 1, "ANOTHER WORKER");
  appendFileSync(join(root, "first.log"), " FUTURE APPEND");
  const read = async (query: string) =>
    fetch(server.address + "/api/artifact?worker=worker-a&kind=log&" + query, {
      headers,
    });
  expect(
    await (await read("evaluation_id=first&as_of=" + second)).json(),
  ).toEqual({ text: "FIRST RUN" });
  expect(await (await read("as_of=" + second)).json()).toEqual({
    text: "SECOND RUN",
  });
  expect((await read("evaluation_id=second&as_of=" + first)).status).toBe(404);
  expect((await read("evaluation_id=foreign")).status).toBe(404);
  expect((await read("evaluation_id=missing")).status).toBe(404);
  writeFileSync(join(root, "first.log"), "CUT");
  const truncated = await read("evaluation_id=first&as_of=" + second);
  expect(truncated.status).toBe(400);
  expect(await truncated.json()).toMatchObject({
    error: "Recorded execution log has been truncated",
  });
});

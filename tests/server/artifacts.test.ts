import { workerFixture } from "../support/research.js";
import { useTestHttps } from "../support/https.js";
import { expect, it } from "vitest";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { httpFixture as fixture } from "../support/http-server.js";
import { readArtifact } from "../../src/server/artifacts.js";
import type { Worker, Evaluation } from "../../src/protocol/index.js";

useTestHttps();

function artifactWorker(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<Worker> = {},
): Worker {
  return {
    ...workerFixture(
      f.service.research(),
      overrides.worker_id ?? "worker",
      "Original assignment",
    ),
    status: "completed",
    description: "Artifact fixture",
    created_at: 1,
    finished_at: 2,
    ...overrides,
  };
}

function repository(root: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("commit", "--allow-empty", "-qm", "baseline");
  return (worker: Worker) => {
    git("worktree", "add", "-q", "-b", worker.branch, worker.worktree_path);
    return (...args: string[]) => git("-C", worker.worktree_path, ...args);
  };
}

it("rejects artifact types that are not used by candidate details", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "worker", (m) =>
    f.store.saveWorker(m, artifactWorker(f)),
  );
  const response = await fetch(
    f.server.address + "/api/artifact?worker=worker&kind=diff",
    { headers: f.headers },
  );
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe("Unknown artifact kind");
});

it("reads submitted report and result from their recorded commit instead of later working files", async () => {
  const f = await fixture();
  const worker = artifactWorker(f);
  const git = repository(f.root)(worker);
  const experiment = worker.experiment_path;
  mkdirSync(experiment);
  const result = { primary: { loss: 0.25 }, auxiliary: {}, selected_runs: [1] };
  writeFileSync(join(experiment, "report.md"), "Committed report");
  writeFileSync(join(experiment, "result.json"), JSON.stringify(result));
  git("add", "evo-worker");
  git("commit", "-qm", "submitted evidence");
  worker.final_commit = git("rev-parse", "HEAD");
  worker.result = result;
  worker.report = {
    file_path: join(experiment, "report.md"),
    content: "Committed report",
  };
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

it("keeps submitted results and reports readable from SQLite after manual cleanup", async () => {
  const f = await fixture();
  const worker = artifactWorker(f, {
    final_commit: "a".repeat(40),
    result: { primary: { loss: 1 }, auxiliary: {}, selected_runs: [1] },
  });
  worker.report = {
    file_path: join(worker.experiment_path, "report.md"),
    content: "Saved report",
  };
  f.store.mutate(f.service.researchId, "completed", (m) =>
    f.store.saveWorker(m, worker),
  );
  rmSync(f.service.research().directory, { recursive: true });
  const read = (kind: string) =>
    readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      kind,
      evaluationId: null,
    });
  expect(await read("report")).toBe("Saved report");
  expect(JSON.parse(await read("result"))).toEqual(worker.result);
  await expect(read("log")).rejects.toThrow(/log is unavailable/);
});

it("returns the tail of a large recorded execution log without a partial first line", async () => {
  const f = await fixture();
  const worker = artifactWorker(f, { status: "evaluating", finished_at: null });
  const directory = join(worker.experiment_path, "run-1");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "execution.log");
  const recorded = "x".repeat(1024 * 1024) + "\nLast recorded line 中文\n";
  writeFileSync(path, recorded);
  const evaluation: Evaluation = {
    evaluation_id: "large-log",
    research_id: f.service.researchId,
    worker_id: worker.worker_id,
    run_number: 1,
    output_directory: join(worker.experiment_path, "run-1"),
    code_commit: worker.parent_commit,
    output_commit: null,
    archive_error: null,
    command: "evaluate",
    status: "succeeded",
    created_at: 1,
    finished_at: 2,
    pid: null,
    process_start_identity: null,
    exit_code: 0,
    metrics: null,
    log_path: path,

    error: null,
  };
  f.store.mutate(f.service.researchId, "execution", (m) => {
    f.store.saveWorker(m, worker);
    f.store.saveEvaluation(m, evaluation);
  });
  expect(
    await readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      kind: "log",
      evaluationId: evaluation.evaluation_id,
    }),
  ).toBe("Last recorded line 中文\n");
  const unknown = f.store.mutate(f.service.researchId, "interrupted", (m) =>
    f.store.saveEvaluation(m, {
      ...evaluation,
      status: "unknown",
      finished_at: null,
    }),
  ).seq;
  const read = (seq: number) =>
    readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      kind: "log",
      evaluationId: evaluation.evaluation_id,
      seq,
    });
  await expect(read(unknown)).rejects.toThrow(
    "not saved for this historical point",
  );
  const stopped = f.store.mutate(f.service.researchId, "stopped", (m) => {
    m.research.status = "stopped";
  }).seq;
  expect(await read(stopped)).toBe("Last recorded line 中文\n");
  await expect(read(unknown)).rejects.toThrow(
    "not saved for this historical point",
  );
});

it("does not silently truncate structured or Markdown evidence to a log-sized limit", async () => {
  const f = await fixture();
  const content = "x".repeat(1024 * 1024) + "\nFinal instruction";
  const worker = artifactWorker(f);
  worker.assignment.content = content;
  f.store.mutate(f.service.researchId, "worker", (m) =>
    f.store.saveWorker(m, worker),
  );
  expect(
    await readArtifact(f.store, f.service.researchId, {
      workerId: worker.worker_id,
      kind: "assignment",
      evaluationId: null,
    }),
  ).toBe(content);
});

it.each(["failed", "succeeded"] as const)(
  "does not read mutable disk logs for an unarchived historical %s run",
  async (status) => {
    const f = await fixture();
    const worker = artifactWorker(f);
    const directory = join(worker.experiment_path, "run-1");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "execution.log");
    const run = {
      evaluation_id: "unarchived",
      output_directory: directory,
      research_id: f.service.researchId,
      worker_id: worker.worker_id,
      run_number: 1,
      status,
      output_commit: null,
      log_path: path,
      created_at: 1,
    } as Evaluation;
    const seq = f.store.mutate(f.service.researchId, "execution", (m) => {
      f.store.saveWorker(m, worker);
      f.store.saveEvaluation(m, run);
    }).seq;
    const read = (seq?: number) =>
      readArtifact(f.store, f.service.researchId, {
        workerId: worker.worker_id,
        kind: "log",
        evaluationId: run.evaluation_id,
        seq,
      });
    writeFileSync(path, "Original failed output");
    await expect(read(seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    writeFileSync(path, "Later repair output");
    await expect(read(seq)).rejects.toThrow(
      "not saved for this historical point",
    );
    expect(await read()).toBe("Later repair output");
  },
);

it("selects an old execution log without exposing another Worker or a future run", async () => {
  const f = await fixture();
  const { root, store, service, server, headers } = f;
  const checkout = repository(root);
  const addWorker = (worker_id: string) => {
    const worker = artifactWorker(f, {
      worker_id,
      status: "evaluating",
      finished_at: null,
    });
    const git = checkout(worker);
    store.mutate(service.researchId, "worker_changed", (m) =>
      store.saveWorker(m, worker),
    );
    return { worker, git };
  };
  const add = (
    evaluation_id: string,
    { worker, git }: ReturnType<typeof addWorker>,
    run_number: number,
    text: string,
    status: Evaluation["status"] = "succeeded",
  ) => {
    const directory = join(worker.experiment_path, "run-" + run_number);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "execution.log");
    writeFileSync(path, text);
    git("add", "--", directory);
    git("commit", "-qm", "Save " + evaluation_id + " output");
    const evaluation = {
      evaluation_id,
      research_id: service.researchId,
      worker_id: worker.worker_id,
      run_number,
      log_path: path,
      output_directory: directory,
      output_commit: git("rev-parse", "HEAD"),
      status,
      created_at: run_number,
    } as Evaluation;
    store.mutate(service.researchId, "evaluation_changed", (m) => {
      store.saveEvaluation(m, evaluation);
    });
    return service.research().state_version;
  };
  const a = addWorker("worker-a");
  const first = add("first", a, 1, "FIRST RUN", "failed");
  const second = add("second", a, 2, "SECOND RUN");
  add("foreign", addWorker("worker-b"), 1, "ANOTHER WORKER");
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
  // Archived logs remain stable even when the worktree is repaired or reset.
  writeFileSync(
    join(a.worker.experiment_path, "run-1", "execution.log"),
    "Future content",
  );
  expect(
    await (await read("evaluation_id=first&as_of=" + second)).json(),
  ).toEqual({ text: "FIRST RUN" });
  rmSync(join(a.worker.experiment_path, "run-1", "execution.log"));
  expect(
    await (await read("evaluation_id=first&as_of=" + second)).json(),
  ).toEqual({ text: "FIRST RUN" });
});

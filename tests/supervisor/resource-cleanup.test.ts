import { pendingResearcherMessages } from "../../src/runner/notification-inbox.js";
import { runtimeFixture } from "../support/runtime.js";
import {
  writeRoleRuntime,
  readRoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { vi, afterEach, expect, it } from "vitest";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { finishResearchRun } from "../../src/supervisor/recovery.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { researchFixture } from "../support/research.js";
import { supervisorRunKey } from "../../src/supervisor/run-record.js";
import { supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["user_stop", "unclean_exit"] as const)(
  "uses a fresh experiment capacity when forking after %s without rewriting the interrupted run",
  async (reason) => {
    const f = await supervisorFixture();
    const service = f.supervisor.service;
    f.store.mutate(f.s.research_id, "old_execution", (m) => {
      m.research.supervisor_instance_id = "old-owner";
      m.research.limits.max_parallel_evaluations = 1;
      f.store.saveWorker(m, { ...f.w, status: "evaluating" });
      f.store.saveEvaluation(m, {
        evaluation_id: "interrupted-run",
        research_id: f.s.research_id,
        worker_id: f.w.worker_id,
        run_number: 1,
        output_directory: join(f.w.experiment_path, "run-1"),
        code_commit: f.w.parent_commit,
        output_commit: null,
        archive_error: null,
        command: "sleep 10",
        status: "running",
        created_at: Date.now(),
        finished_at: null,
        pid: 2147483647,
        process_start_identity: "old-process",
        exit_code: null,
        metrics: null,
        log_path: join(f.w.experiment_path, "run-1", "execution.log"),
        error: null,
      });
    });
    f.store.saveSupervisorRun(supervisorRunKey(f.s.research_id, "old-owner"), {
      started_at: Date.now(),
    });
    writeRoleRuntime(f.store, f.s.research_id, f.w.worker_id, {
      ...runtimeFixture("worker"),
      worker_id: f.w.worker_id,
      cleanup: { status: "confirmed" },
    });
    expect(service.hasEvaluationCapacity()).toBe(false);
    await finishResearchRun(f.store, f.s.research_id, "old-owner", reason);
    const interrupted = f.store.evaluations(f.s.research_id)[0]!;
    expect(interrupted.status).toBe("unknown");
    expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "interrupted",
    );
    const fork = researchFixture(f.root, "fork");
    fork.limits.max_parallel_evaluations = 1;
    f.store.createResearch(fork, { parentResearchId: f.s.research_id });
    const forkService = new ResearchService(f.store, fork.research_id);
    await forkService.reconcileExecutions();
    expect(forkService.hasEvaluationCapacity()).toBe(true);
    expect(f.store.evaluations(f.s.research_id)).toEqual([interrupted]);
  },
);

it("reserves terminal Worker capacity until both Worker and Reviewer cleanup are confirmed", async () => {
  const f = await supervisorFixture();
  f.supervisor.service.startReview(
    f.w.worker_id,
    { commit: f.w.parent_commit },
    "test",
    "test-reviewer",
  );
  const { service } = f.supervisor;
  const pending = () => pendingResearcherMessages(f.store, f.s.research_id);
  const worker = f.w.worker_id;
  writeRoleRuntime(f.store, f.s.research_id, f.w.worker_id, {
    ...runtimeFixture("worker"),
    worker_id: f.w.worker_id,
    cleanup: { status: "pending" as const },
  });
  service.workerProblem(
    worker,
    "Review failed",
    "running",
    "reviewer",
    "review",
  );
  expect(pending()).toMatchObject([{ kind: "worker_problem" }]);
  service.workerProblem(worker, "Process exited", "failed", "worker", "run");
  expect(pending()).toEqual([]);
  writeRoleRuntime(f.store, f.s.research_id, "review:test", {
    ...runtimeFixture("reviewer"),
    request_id: "test",
    worker_id: f.w.worker_id,
    cleanup: { status: "unconfirmed" },
  });
  service.agentCleanupUnconfirmed("reviewer", worker, "Missing receipt");
  expect(pending()).toMatchObject([
    { kind: "cleanup_unconfirmed", text: expect.stringContaining(worker) },
  ]);
  expect([...f.supervisor.service.reservedWorkerIds()]).toEqual([
    f.w.worker_id,
  ]);
  writeRoleRuntime(f.store, f.s.research_id, f.w.worker_id, {
    ...runtimeFixture("worker"),
    worker_id: f.w.worker_id,
    cleanup: { status: "confirmed" },
  });
  expect([...f.supervisor.service.reservedWorkerIds()]).toEqual([
    f.w.worker_id,
  ]);
  expect(pending().map((m) => m.kind)).toEqual(["cleanup_unconfirmed"]);
  writeRoleRuntime(f.store, f.s.research_id, "review:test", {
    ...runtimeFixture("reviewer"),
    request_id: "test",
    worker_id: f.w.worker_id,
    cleanup: { status: "confirmed" },
  });
  expect(pending().map((m) => m.kind)).toEqual([
    "worker_problem",
    "worker_problem",
    "cleanup_unconfirmed",
  ]);
  expect(f.supervisor.service.reservedWorkerIds().size).toBe(0);
});

it("recovery requires a matching cleanup receipt and can accept a late receipt", async () => {
  const { reconcileRoleCleanup } =
    await import("../../src/supervisor/processes.js");
  const { writeGuardReport, legacyGuardReport, databaseGuardReport } =
    await import("../../src/resources/guard-report.js");
  const f = await supervisorFixture();
  const key = [f.s.research_id, f.w.worker_id] as const;
  const runtime = {
    ...runtimeFixture("worker"),
    nonce: "launch-one",
    worker_id: f.w.worker_id,
    guard_pid: 2147483647,
    guard_start_identity: null,
    cleanup: { status: "pending" as const },
  };
  writeRoleRuntime(f.store, ...key, runtime);
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("unconfirmed");
  await mkdir(join(f.s.directory, "logs"), { recursive: true });
  const target = legacyGuardReport(
    f.s.directory,
    "worker",
    f.w.worker_id,
    runtime.nonce,
  );
  writeGuardReport(
    { ...target, launch: "wrong-launch" },
    { pid: runtime.guard_pid, confirmed: true, errors: [] },
  );
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("unconfirmed");
  writeGuardReport(target, {
    pid: runtime.guard_pid,
    confirmed: true,
    errors: [],
  });
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("confirmed");

  const writeTransaction = vi.spyOn(f.store, "immediate");
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(writeTransaction).not.toHaveBeenCalled();
  await expect(readFile(target.path)).resolves.toBeDefined();

  const temporary = databaseGuardReport(
    f.store.path,
    "worker",
    f.w.worker_id,
    runtime.nonce,
  );
  writeGuardReport(temporary, {
    pid: runtime.guard_pid,
    confirmed: true,
    errors: [],
  });
  await reconcileRoleCleanup(f.store, f.s.research_id);
  await expect(readFile(temporary.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("keeps the Supervisor running when a Researcher retry is blocked on cleanup", async () => {
  const f = await supervisorFixture({
    runRole: async () => {
      throw new Error("must not launch");
    },
  });
  f.store.mutate(f.s.research_id, "retry_requested", (m) => {
    m.research.researcher_status = "starting";
    f.store.saveWorker(m, { ...f.w, status: "failed" });
  });
  writeRoleRuntime(f.store, f.s.research_id, "researcher", {
    ...runtimeFixture("researcher"),
    nonce: "old",
    done: true,
    pid: null,
    start_identity: null,
    cleanup: { status: "unconfirmed", error: "ProcessGuard receipt missing" },
  });
  await expect(f.internal.schedule()).resolves.toBeUndefined();
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "paused",
    pause_reason: "researcher_error",
    researcher_status: "failed",
    last_error: {
      operation: "cleanup",
      message: "ProcessGuard receipt missing",
    },
  });
});

it("records missing startup ownership as unconfirmed only after the role exits", async () => {
  const { reconcileRoleCleanup } =
    await import("../../src/supervisor/processes.js");
  const { processIdentity } = await import("../../src/process/identity.js");
  const f = await supervisorFixture();
  const key = [f.s.research_id, f.w.worker_id] as const;
  const runtime = {
    ...runtimeFixture("worker"),
    worker_id: f.w.worker_id,
    nonce: "startup-crash",
    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    cleanup: { status: "pending" as const },
  };
  writeRoleRuntime(f.store, ...key, runtime);
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("pending");
  writeRoleRuntime(f.store, ...key, { ...runtime, pid: 2147483647 });
  await reconcileRoleCleanup(
    f.store,
    f.s.research_id,
    new Set([runtime.nonce]),
  );
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("pending");
  const seq = f.store.getResearch(f.s.research_id).state_version;
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(readRoleRuntime(f.store, ...key)?.cleanup).toMatchObject({
    status: "unconfirmed",
    error: expect.stringContaining("before ProcessGuard registration"),
  });
  expect(f.store.getResearch(f.s.research_id).state_version).toBe(seq);
  expect(f.supervisor.service.reservedWorkerIds().has(f.w.worker_id)).toBe(
    true,
  );
});

it("consumes an unregistered Agent receipt only after its Supervisor and writers have stopped", async () => {
  const { reconcileRoleCleanup } =
    await import("../../src/supervisor/processes.js");
  const { databaseGuardReport, writeGuardReport } =
    await import("../../src/resources/guard-report.js");
  const { processIdentity } = await import("../../src/process/identity.js");
  const f = await supervisorFixture();
  const researchId = f.s.research_id;
  const key = [researchId, f.w.worker_id] as const;
  const role = {
    ...runtimeFixture("worker"),
    worker_id: f.w.worker_id,
    nonce: "startup-crash",
    pid: 2147483647,
    start_identity: "old-role",
    cleanup: { status: "pending" as const },
  };
  writeRoleRuntime(f.store, ...key, role);
  const identity = await processIdentity(process.pid);
  f.store.mutate(researchId, "live_owner", (m) => {
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = identity;
    return {};
  });
  const receipt = databaseGuardReport(
    f.store.path,
    role.role,
    role.worker_id,
    role.nonce,
  );
  writeGuardReport(receipt, { pid: 2147483646, confirmed: true, errors: [] });
  await reconcileRoleCleanup(f.store, researchId);
  await expect(readFile(receipt.path)).resolves.toBeDefined();

  f.store.mutate(researchId, "stopped_owner", (m) => {
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
    return {};
  });
  writeGuardReport(receipt, { pid: process.pid, confirmed: true, errors: [] });
  await reconcileRoleCleanup(f.store, researchId);
  await expect(readFile(receipt.path)).resolves.toBeDefined();

  writeGuardReport(receipt, {
    pid: 2147483646,
    confirmed: false,
    errors: ["cleanup timed out"],
  });
  await reconcileRoleCleanup(f.store, researchId);
  await expect(readFile(receipt.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(readRoleRuntime(f.store, ...key)).toMatchObject({
    cleanup: {
      status: "unconfirmed",
      error: expect.stringContaining("cleanup timed out"),
    },
  });
  expect(readRoleRuntime(f.store, ...key)?.guard_pid).toBeUndefined();
});

it("keeps checking a terminal Worker's missing receipt across live scheduling passes", async () => {
  const { writeGuardReport, databaseGuardReport } =
    await import("../../src/resources/guard-report.js");
  const f = await supervisorFixture({
    runRole: async ({ signal }) => {
      await new Promise<void>((resolve) =>
        signal!.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const key = [f.s.research_id, f.w.worker_id] as const;
  f.supervisor.service.workerProblem(
    f.w.worker_id,
    "Exited",
    "failed",
    "worker",
    "run",
  );
  const pending = () => pendingResearcherMessages(f.store, f.s.research_id);
  const runtime = {
    ...runtimeFixture("worker"),
    worker_id: f.w.worker_id,
    done: true,
    guard_pid: 2147483647,
    cleanup: { status: "pending" as const },
  };
  writeRoleRuntime(f.store, ...key, runtime);
  await f.internal.schedule();
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("unconfirmed");
  await f.internal.schedule();
  expect(pending()).toEqual([]);
  const report = databaseGuardReport(
    f.store.path,
    "worker",
    f.w.worker_id,
    runtime.nonce,
  );
  writeGuardReport(report, {
    pid: runtime.guard_pid,
    confirmed: true,
    errors: [],
  });
  await f.internal.schedule();
  expect(readRoleRuntime(f.store, ...key)?.cleanup?.status).toBe("confirmed");
  expect(pending()).toMatchObject([
    { kind: "worker_problem", worker_id: f.w.worker_id },
  ]);
  await expect(readFile(report.path)).rejects.toMatchObject({ code: "ENOENT" });
});

import { vi, afterEach, expect, it } from "vitest";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Runtime } from "../../src/supervisor/main.js";
import { supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it("reserves terminal Worker capacity until both Worker and Reviewer cleanup are confirmed", async () => {
  const f = await supervisorFixture();
  f.supervisor.service.updateWorker(f.w.worker_id, { status: "failed" });
  const key = "runtime:" + f.s.research_id + ":";
  f.store.setSetting(key + f.w.worker_id, {
    worker_id: f.w.worker_id,
    cleanup: { status: "pending" },
  });
  f.store.setSetting(key + "review:test", {
    worker_id: f.w.worker_id,
    cleanup: { status: "unconfirmed" },
  });
  expect([...f.supervisor.service.reservedWorkerIds()]).toEqual([
    f.w.worker_id,
  ]);
  f.store.setSetting(key + f.w.worker_id, {
    worker_id: f.w.worker_id,
    cleanup: { status: "confirmed" },
  });
  expect([...f.supervisor.service.reservedWorkerIds()]).toEqual([
    f.w.worker_id,
  ]);
  f.store.setSetting(key + "review:test", {
    worker_id: f.w.worker_id,
    cleanup: { status: "confirmed" },
  });
  expect(f.supervisor.service.reservedWorkerIds().size).toBe(0);
});

it("recovery requires a matching cleanup receipt and can accept a late receipt", async () => {
  const { reconcileRoleCleanup } = await import(
    "../../src/supervisor/lifecycle.js"
  );
  const { writeGuardReport, roleGuardReport } = await import(
    "../../src/resources/guard-report.js"
  );
  const f = await supervisorFixture();
  const key = "runtime:" + f.s.research_id + ":" + f.w.worker_id;
  const runtime = {
    role: "worker",
    nonce: "launch-one",
    worker_id: f.w.worker_id,
    guard_pid: 2147483647,
    guard_start: null,
    cleanup: { status: "pending" },
  };
  f.store.setSetting(key, runtime);
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(f.store.setting<Runtime>(key)?.cleanup?.status).toBe("unconfirmed");
  await mkdir(join(f.s.directory, "logs"), { recursive: true });
  const target = roleGuardReport(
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
  expect(f.store.setting<Runtime>(key)?.cleanup?.status).toBe("unconfirmed");
  writeGuardReport(target, {
    pid: runtime.guard_pid,
    confirmed: true,
    errors: [],
  });
  await reconcileRoleCleanup(f.store, f.s.research_id);
  expect(f.store.setting<Runtime>(key)?.cleanup?.status).toBe("confirmed");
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
  f.store.setSetting("runtime:" + f.s.research_id + ":researcher", {
    role: "researcher",
    nonce: "old",
    done: true,
    pid: null,
    start: null,
    cleanup: { status: "unconfirmed", error: "ProcessGuard receipt missing" },
  });
  await expect(f.internal.schedule()).resolves.toBeUndefined();
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "running",
    researcher_status: "failed",
    last_error: {
      operation: "cleanup",
      message: "ProcessGuard receipt missing",
    },
  });
});

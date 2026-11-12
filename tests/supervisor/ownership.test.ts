import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as processIdentities from "../../src/process/identity.js";
import { processIdentity } from "../../src/process/identity.js";
import { inspectProcess } from "../../src/process/state.js";
import {
  roleGuardReport,
  writeGuardReport,
} from "../../src/resources/guard-report.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import { Supervisor } from "../../src/supervisor/main.js";
import {
  requireSupervisorCommandCleanup,
  researchOwnerState,
  waitForRoleProcesses,
} from "../../src/supervisor/processes.js";
import { reconcileStoppedResearch } from "../../src/supervisor/recovery.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { researchFixture } from "../support/research.js";

afterEach(() => vi.restoreAllMocks());

it("reports an absent owner as stopped", async () => {
  expect(
    await researchOwnerState({
      supervisor_pid: null,
      supervisor_start_identity: null,
    }),
  ).toBe("stopped");
});

it("runs with a command guard whose start identity cannot be queried", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({ onReady: () => ready.resolve() });
  f.internal.schedule = async () => {};
  const actualIdentity = processIdentity;
  vi.spyOn(processIdentities, "processIdentity").mockImplementation((pid) =>
    pid === process.pid ? actualIdentity(pid) : Promise.resolve(null),
  );
  const running = f.run();
  await ready.promise;
  const research = f.store.getResearch(f.s.research_id);
  const key = supervisorRunKey(
    f.s.research_id,
    research.supervisor_instance_id!,
  );
  expect(f.store.metadata<SupervisorRun>(key)?.guard).toMatchObject({
    pid: expect.any(Number),
    start_identity: null,
    cleanup: { status: "pending" },
  });
  f.supervisor.stop(5000, "user_stop");
  await running;
  expect(f.store.metadata<SupervisorRun>(key)).toMatchObject({
    guard: { start_identity: null, cleanup: { status: "confirmed" } },
    exit: { reason: "user_stop" },
  });
});

it("reports the current process with its recorded identity as alive", async () => {
  const start = await processIdentity(process.pid);
  expect(start).not.toBeNull();
  expect(
    await researchOwnerState({
      supervisor_pid: process.pid,
      supervisor_start_identity: start,
    }),
  ).toBe("alive");
});

it("refuses a second live owner and releases ownership on normal host shutdown", async () => {
  const ready = deferred<void>();
  const close = vi.fn(async () => {});
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close } as unknown as ProcessGuard,
  });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.run();
  await ready.promise;
  const prepare = vi.fn();
  const other = new Supervisor(f.store, f.s.research_id, { prepare });
  await expect(other.run()).rejects.toThrow("already owned");
  expect(prepare).not.toHaveBeenCalled();
  expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBe(process.pid);
  f.supervisor.stop(200);
  f.supervisor.stop(200);
  await running;
  expect(close).toHaveBeenCalledTimes(1);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    supervisor_pid: null,
    supervisor_start_identity: null,
    supervisor_url: null,
  });
});

it("rolls back context preparation together with ownership when startup fails", async () => {
  const f = await supervisorFixture({
    prepare: (mutation) => {
      mutation.research.researcher_status = "starting";
      f.store.setMetadata("prepared-context", { source: "old-session" });
      throw new Error("invalid saved context");
    },
  });
  const before = f.store.snapshot(f.s.research_id);
  await expect(f.run()).rejects.toThrow("invalid saved context");
  expect(f.store.snapshot(f.s.research_id)).toEqual(before);
  expect(f.store.metadata("prepared-context")).toBeUndefined();
  const logs = join(f.s.directory, "logs");
  const receipt = (await readdir(logs)).find(
    (name) => name.startsWith("supervisor-") && name.endsWith(".cleanup.json"),
  );
  expect(receipt).toBeDefined();
  const cleanup = JSON.parse(await readFile(join(logs, receipt!), "utf8"));
  expect(cleanup).toMatchObject({ confirmed: true, errors: [] });
  expect(await inspectProcess(cleanup.pid)).toBe("exited");
  const { projectIdentity } = await import("../../src/supervisor/project.js");
  expect(
    f.store.metadata("project_owner:" + (await projectIdentity(f.root))),
  ).toBeUndefined();
});

it("preserves read-only recovery but blocks repository handover without a command guard receipt", async () => {
  const f = await supervisorFixture();
  const instance = "unclean-command-owner";
  const report = roleGuardReport(
    f.s.directory,
    "supervisor",
    f.s.research_id,
    instance,
  );
  await mkdir(join(f.s.directory, "logs"), { recursive: true });
  const key = supervisorRunKey(f.s.research_id, instance);
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = instance;
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
    f.store.setMetadata(key, {
      started_at: "2026-01-01T00:00:00Z",
      guard: {
        pid: 999999998,
        start_identity: "gone-guard",
        cleanup: { status: "pending" },
      },
    } satisfies SupervisorRun);
  });
  await expect(
    reconcileStoppedResearch(f.store, f.s.research_id),
  ).resolves.toBe(true);
  expect(f.store.metadata<SupervisorRun>(key)?.exit?.reason).toBe(
    "unclean_exit",
  );
  expect(f.store.getResearch(f.s.research_id).status).toBe("stopped");
  expect(f.store.metadata<SupervisorRun>(key)?.guard?.cleanup.status).toBe(
    "unconfirmed",
  );
  await expect(f.run()).rejects.toThrow(
    "Supervisor repository command cleanup is unconfirmed",
  );
  const { projectIdentity } = await import("../../src/supervisor/project.js");
  f.store.setMetadata(
    "project_owner:" + (await projectIdentity(f.root)),
    f.s.research_id,
  );
  const another = researchFixture(f.root, "another-research");
  f.store.createResearch(another);
  await expect(
    new Supervisor(f.store, another.research_id).run(),
  ).rejects.toThrow("Supervisor repository command cleanup is unconfirmed");
  writeGuardReport(report, { pid: 999999998, confirmed: true, errors: [] });
  await expect(
    reconcileStoppedResearch(f.store, f.s.research_id),
  ).resolves.toBe(false);
  expect(f.store.metadata<SupervisorRun>(key)).toMatchObject({
    guard: { cleanup: { status: "confirmed" } },
    exit: { reason: "unclean_exit" },
  });
  expect(() =>
    requireSupervisorCommandCleanup(f.store, f.s.research_id),
  ).not.toThrow();
});

it("waits for the old Supervisor command guard even if an exit receipt already exists", async () => {
  const f = await supervisorFixture();
  const instance = "closed-command-owner";
  const key = supervisorRunKey(f.s.research_id, instance);
  const identity = (await processIdentity(process.pid))!;
  f.store.mutate(f.s.research_id, "closed_owner", (m) => {
    m.research.supervisor_instance_id = instance;
    m.research.supervisor_pid = null;
    m.research.status = "stopped";
    f.store.setMetadata(key, {
      started_at: "2026-01-01T00:00:00Z",
      exit: { reason: "user_stop", recorded_at: "2026-01-01T00:00:01Z" },
      guard: {
        pid: process.pid,
        start_identity: identity,
        cleanup: { status: "confirmed" },
      },
    } satisfies SupervisorRun);
  });
  await expect(
    waitForRoleProcesses(f.store, f.s.research_id, 20),
  ).rejects.toThrow("Supervisor ProcessGuard");
});

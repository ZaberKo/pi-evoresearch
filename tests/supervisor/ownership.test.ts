import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as processIdentities from "../../src/process/identity.js";
import { processIdentity } from "../../src/process/identity.js";
import { inspectProcess } from "../../src/process/state.js";
import {
  databaseGuardReport,
  legacyGuardReport,
  writeGuardReport,
} from "../../src/resources/guard-report.js";
import { git } from "../../src/git.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import { Supervisor } from "../../src/supervisor/main.js";
import {
  requireSupervisorCommandCleanup,
  researchOwnerState,
  waitForRoleProcesses,
} from "../../src/supervisor/processes.js";
import {
  confirmResearchCleanup,
  reconcileInterruptedResearches,
  reconcileStoppedResearch,
} from "../../src/supervisor/recovery.js";
import { projectClaim, projectIdentity } from "../../src/supervisor/project.js";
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
  expect(await readdir(dirname(f.store.path))).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/\.cleanup\.json$/)]),
  );
  expect(
    f.store.metadata("project_owner:" + (await projectIdentity(f.root))),
  ).toBeUndefined();
});

it("preserves read-only recovery but blocks repository handover without a command guard receipt", async () => {
  const f = await supervisorFixture();
  const instance = "unclean-command-owner";
  const report = legacyGuardReport(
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
  f.store.setMetadata(
    "project_owner:" + (await projectIdentity(f.root)),
    f.s.research_id,
  );
  const another = researchFixture(f.root, "another-research");
  await mkdir(another.directory, { recursive: true });
  f.store.createResearch(another);
  await expect(
    new Supervisor(f.store, another.research_id).run(),
  ).rejects.toThrow("Supervisor repository command cleanup is unconfirmed");
  writeGuardReport(report, {
    pid: 999999998,
    confirmed: false,
    errors: ["cleanup timed out"],
  });
  await reconcileStoppedResearch(f.store, f.s.research_id);
  expect(f.store.metadata<SupervisorRun>(key)?.guard?.cleanup).toEqual({
    status: "unconfirmed",
    error: "ProcessGuard PID 999999998: cleanup timed out",
  });
  expect(await readFile(report.path, "utf8")).toContain("cleanup timed out");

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
  const writeTransaction = vi.spyOn(f.store, "immediate");
  await waitForRoleProcesses(f.store, f.s.research_id);
  expect(writeTransaction).not.toHaveBeenCalled();
});

it("confirms cleanup after the repository moves and allows a new research at the original path", async () => {
  const f = await supervisorFixture();
  const repo = join(f.root, "project");
  await mkdir(repo);
  await git(repo, ["init", "--quiet"]);
  const old = researchFixture(repo, "old000000001");
  await mkdir(old.directory, { recursive: true });
  f.store.createResearch(old);
  const ready = deferred<void>();
  const supervisor = new Supervisor(f.store, old.research_id, {
    onReady: () => ready.resolve(),
  });
  vi.spyOn(
    supervisor as unknown as { schedule(): Promise<void> },
    "schedule",
  ).mockResolvedValue();
  const running = supervisor.run();
  f.onCleanup(async () => {
    supervisor.stop(0);
    await running.catch(() => {});
  });
  await Promise.race([ready.promise, running]);
  const instance = f.store.getResearch(old.research_id).supervisor_instance_id!;
  const identity = await projectIdentity(repo);
  await rename(repo, join(f.root, "old-project"));
  await mkdir(repo);
  await git(repo, ["init", "--quiet"]);
  expect(await projectIdentity(repo)).toBe(identity);
  supervisor.stop(5000, "user_stop");
  await running;

  const run = f.store.metadata<SupervisorRun>(
    supervisorRunKey(old.research_id, instance),
  );
  expect(run).toMatchObject({
    exit: { reason: "user_stop" },
    guard: { cleanup: { status: "confirmed" } },
  });
  expect(await inspectProcess(run!.guard!.pid)).toBe("exited");
  expect(await readdir(dirname(f.store.path))).not.toContain(
    `state.sqlite.guard-supervisor-${old.research_id}-${instance}.cleanup.json`,
  );
  const next = researchFixture(repo, "new000000001");
  await mkdir(next.directory, { recursive: true });
  f.store.createResearch(next);
  f.store.immediate(await projectClaim(f.store, next.research_id));
  expect(f.store.metadata("project_owner:" + identity)).toBe(next.research_id);
});

it("lets the operator confirm one blocked run while preserving the missing receipt record", async () => {
  const f = await supervisorFixture();
  const instance = "missing-receipt";
  const key = supervisorRunKey(f.s.research_id, instance);
  const identity = "project_owner:" + (await projectIdentity(f.root));
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = instance;
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
    f.store.setMetadata(identity, f.s.research_id);
    f.store.setMetadata(key, {
      started_at: null,
      guard: {
        pid: 999999998,
        start_identity: "gone-guard",
        cleanup: { status: "pending" },
      },
    } satisfies SupervisorRun);
  });
  const next = researchFixture(f.root, "new000000001");
  await mkdir(next.directory, { recursive: true });
  f.store.createResearch(next);
  const claim = await projectClaim(f.store, next.research_id);
  expect(() => f.store.immediate(claim)).toThrow(
    "/evoresearch force-unlock " + f.s.research_id,
  );

  await expect(
    confirmResearchCleanup(f.store.path, f.s.research_id, async () => {
      f.store.mutate(f.s.research_id, "replacement_run", (m) => {
        m.research.supervisor_instance_id = "another-run";
        return {};
      });
      return true;
    }),
  ).rejects.toThrow("Supervisor instance changed");
  expect(
    f.store.metadata<SupervisorRun>(key)?.manual_cleanup_confirmed_at,
  ).toBeUndefined();
  f.store.mutate(f.s.research_id, "restore_run", (m) => {
    m.research.supervisor_instance_id = instance;
    return {};
  });

  const confirm = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await expect(
    confirmResearchCleanup(f.store.path, f.s.research_id, confirm),
  ).resolves.toBe("cancelled");
  expect(() => f.store.immediate(claim)).toThrow("cleanup is unconfirmed");

  const legacy = legacyGuardReport(
    f.s.directory,
    "supervisor",
    f.s.research_id,
    instance,
  );
  await expect(
    confirmResearchCleanup(f.store.path, f.s.research_id, async ({ error }) => {
      expect(error).toContain("could not be confirmed");
      await mkdir(dirname(legacy.path), { recursive: true });
      writeGuardReport(legacy, {
        pid: 999999998,
        confirmed: false,
        errors: ["Git process did not exit"],
      });
      return true;
    }),
  ).rejects.toThrow(/Cleanup details changed.*Git process did not exit/);
  expect(() => f.store.immediate(claim)).toThrow("cleanup is unconfirmed");

  await expect(
    confirmResearchCleanup(f.store.path, f.s.research_id, confirm),
  ).resolves.toBe("confirmed");
  expect(confirm).toHaveBeenLastCalledWith({
    instance,
    pid: 999999998,
    error: expect.stringContaining("Git process did not exit"),
  });
  expect(f.store.metadata<SupervisorRun>(key)).toMatchObject({
    manual_cleanup_confirmed_at: expect.any(String),
    guard: { cleanup: { status: "unconfirmed" } },
  });
  f.store.immediate(await projectClaim(f.store, next.research_id));
  expect(f.store.metadata(identity)).toBe(next.research_id);
});

it("removes receipts from dead, unregistered Supervisors and preserves the others", async () => {
  const f = await supervisorFixture();
  const dead = { pid: 2147483647, start_identity: null };
  const live = {
    pid: process.pid,
    start_identity: await processIdentity(process.pid),
  };
  const registered = "registered01";
  f.store.setMetadata(supervisorRunKey(f.s.research_id, registered), {
    started_at: null,
  } satisfies SupervisorRun);
  const write = (instance: string, owner: typeof live) => {
    const target = databaseGuardReport(
      f.store.path,
      "supervisor",
      f.s.research_id,
      instance,
    );
    writeGuardReport(
      { ...target, owner },
      { pid: 999999998, confirmed: true, errors: [] },
    );
    return target.path;
  };

  const orphaned = write("orphanguard1", dead);
  const stillStarting = write("liveguard001", live);
  const recorded = write(registered, dead);
  await reconcileInterruptedResearches(f.store.path);
  await expect(readFile(orphaned)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(stillStarting)).resolves.toBeDefined();
  await expect(readFile(recorded)).resolves.toBeDefined();
});

it("retains a receipt until its result commits and preserves the reported error after consuming it", async () => {
  const f = await supervisorFixture();
  const instance = "pending-receipt";
  const key = supervisorRunKey(f.s.research_id, instance);
  const target = databaseGuardReport(
    f.store.path,
    "supervisor",
    f.s.research_id,
    instance,
  );
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = instance;
    f.store.setMetadata(key, {
      started_at: null,
      guard: {
        pid: 999999998,
        start_identity: "gone-guard",
        cleanup: { status: "pending" },
      },
    } satisfies SupervisorRun);
  });
  writeGuardReport(target, {
    pid: 999999998,
    confirmed: false,
    errors: ["cleanup timed out"],
  });
  vi.spyOn(f.store, "setMetadata").mockImplementationOnce(() => {
    throw new Error("write failed");
  });
  await expect(waitForRoleProcesses(f.store, f.s.research_id)).rejects.toThrow(
    "write failed",
  );
  expect(await readdir(dirname(f.store.path))).toContain(
    `state.sqlite.guard-supervisor-${f.s.research_id}-${instance}.cleanup.json`,
  );
  await waitForRoleProcesses(f.store, f.s.research_id);
  expect(await readdir(dirname(f.store.path))).not.toContain(
    `state.sqlite.guard-supervisor-${f.s.research_id}-${instance}.cleanup.json`,
  );
  await waitForRoleProcesses(f.store, f.s.research_id);
  expect(f.store.metadata<SupervisorRun>(key)?.guard?.cleanup).toEqual({
    status: "unconfirmed",
    error: "ProcessGuard PID 999999998: cleanup timed out",
  });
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

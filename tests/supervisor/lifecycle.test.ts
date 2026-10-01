import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import type { Evaluation } from "../../src/protocol/index.js";
import { Supervisor } from "../../src/supervisor/main.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import {
  researchOwnerState,
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/lifecycle.js";
import { processIdentity } from "../../src/process/identity.js";
import {
  supervisorFixture,
  workerFixture,
  deferred,
} from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each([null, "user", "budget"] as const)(
  "records stopped directly and restores dispatch from pause reason %s on explicit startup",
  async (reason) => {
    const ready = deferred<void>();
    const f = await supervisorFixture({ onReady: () => ready.resolve() });
    f.internal.schedule = async () => {};
    f.store.mutate(f.s.research_id, "saved_stopped", (m) => {
      m.research.status = "stopped";
      m.research.researcher_status = "stopped";
      m.research.pause_reason = reason;
    });
    const running = f.run();
    await ready.promise;
    expect(f.store.getResearch(f.s.research_id).status).toBe(
      reason === null ? "running" : "paused",
    );
    f.supervisor.stop(100, "user_stop");
    await running;
    const research = f.store.getResearch(f.s.research_id);
    expect(research.status).toBe("stopped");
    expect(research.pause_reason).toBe(reason);
    const run = f.store.metadata<SupervisorRun>(
      supervisorRunKey(research.research_id, research.supervisor_instance_id!),
    );
    expect(run?.exit?.reason).toBe("user_stop");
    expect(run).not.toHaveProperty("state");
    expect(run).not.toHaveProperty("supervisor_instance_id");
  },
);

it("reports an absent owner as stopped", async () => {
  expect(
    await researchOwnerState({
      supervisor_pid: null,
      supervisor_start_identity: null,
    }),
  ).toBe("stopped");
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
  const { projectIdentity } = await import("../../src/supervisor/project.js");
  expect(
    f.store.metadata("project_owner:" + (await projectIdentity(f.root))),
  ).toBeUndefined();
});

it("records multiple interrupted Workers and executions before releasing the owner and HTTP server", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  for (const id of [f.w.worker_id, "other-worker"]) {
    f.store.mutate(f.s.research_id, "active_fixture", (m) => {
      const w = {
        ...(id === f.w.worker_id ? f.w : workerFixture(f.s, id)),
        status: "evaluating" as const,
      };
      f.store.saveWorker(m, w);
      const e: Evaluation = {
        evaluation_id: "eval-" + id,
        research_id: f.s.research_id,
        worker_id: id,
        run_number: 1,
        output_directory: join(f.root, id),
        candidate_commit: f.s.baseline.commit,

        command: "test",
        status: "running",
        created_at: 1,
        finished_at: null,
        pid: null,
        process_start_identity: null,
        exit_code: null,
        metrics: null,
        log_path: join(f.root, id, "execution.log"),

        error: null,
      };
      f.store.saveEvaluation(m, e);
    });
  }
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.run();
  await ready.promise;
  const address = f.store.getResearch(f.s.research_id).supervisor_url!;
  f.supervisor.stop(0);
  await running;
  expect(f.store.workers(f.s.research_id).map((w) => w.status)).toEqual([
    "interrupted",
    "interrupted",
  ]);
  expect(f.store.evaluations(f.s.research_id).map((e) => e.status)).toEqual([
    "unknown",
    "unknown",
  ]);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    supervisor_pid: null,
    supervisor_start_identity: null,
    supervisor_url: null,
  });
  const seq = f.store.getResearch(f.s.research_id).state_version;
  const current = f.store.snapshot(f.s.research_id, seq);
  f.store.mutate(f.s.research_id, "later", () => {});
  expect(f.store.snapshot(f.s.research_id, seq)).toEqual(current);
  await expect(fetch(address + "/api/meta")).rejects.toThrow();
});

it("closes the HTTP server and releases ownership even when interruption recording fails", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  f.supervisor.service.updateWorker(f.w.worker_id, { status: "running" });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.run();
  await ready.promise;
  const address = f.store.getResearch(f.s.research_id).supervisor_url!;
  vi.spyOn(f.store, "saveWorker").mockImplementation(() => {
    throw new Error("injected write failure");
  });
  f.supervisor.stop(0);
  await expect(running).rejects.toThrow("injected write failure");
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    supervisor_pid: null,
    supervisor_url: null,
    last_error: {
      source: "supervisor",
      operation: "shutdown",
      occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      message: "injected write failure",
    },
  });
  await expect(fetch(address + "/api/meta")).rejects.toThrow();
});

it.each([false, true])(
  "bounds shutdown when a role ignores cancellation (wall clock frozen: %s)",
  async (frozen) => {
    const ready = deferred<void>();
    const started = deferred<void>();
    const never = deferred<void>();
    const f = await supervisorFixture({
      onReady: () => ready.resolve(),
      shellGuard: { close: async () => {} } as unknown as ProcessGuard,
      runRole: async () => {
        started.resolve();
        await never.promise;
      },
    });
    f.internal.schedule = async () => {};
    vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
    f.onCleanup(() => never.resolve());
    const running = f.run();
    await ready.promise;
    await f.internal.launch("researcher");
    await started.promise;
    if (frozen) vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const before = performance.now();
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    f.supervisor.stop(30);
    await vi.waitFor(() => expect(settled).toBe(true), {
      timeout: 1000,
      interval: 20,
    });
    await running;
    expect(performance.now() - before).toBeLessThan(500);
    expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeNull();
    never.resolve();
  },
);

it.each(["role", "guard"] as const)(
  "retains project ownership after a user-stop timeout until the %s settles",
  async (pending) => {
    const ready = deferred<void>();
    const release = deferred<void>();
    const f = await supervisorFixture({
      onReady: () => ready.resolve(),
      shellGuard: {
        close: () =>
          pending === "guard" ? release.promise : Promise.resolve(),
      } as unknown as ProcessGuard,
      runRole: () => release.promise,
    });
    f.internal.schedule = async () => {};
    const running = f.run();
    f.onCleanup(async () => {
      release.resolve();
      f.supervisor.stop(0, "normal_exit");
      await running.catch(() => {});
    });
    await ready.promise;
    if (pending === "role") await f.internal.launch("researcher");
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    f.supervisor.stop(20, "user_stop");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    const current = f.store.getResearch(f.s.research_id);
    expect(current.supervisor_pid).toBe(process.pid);
    expect(
      f.store.metadata<SupervisorRun>(
        supervisorRunKey(f.s.research_id, current.supervisor_instance_id!),
      )?.exit,
    ).toBeUndefined();
    await expect(
      new Supervisor(f.store, f.s.research_id).run(),
    ).rejects.toThrow("already owned");
    release.resolve();
    await running;
    expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeNull();
    expect(
      f.store.metadata<SupervisorRun>(
        supervisorRunKey(f.s.research_id, current.supervisor_instance_id!),
      )?.exit?.reason,
    ).toBe("user_stop");
  },
);

it("bounds a pending user stop when the host subsequently exits", async () => {
  const ready = deferred<void>();
  const release = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: () => release.promise } as unknown as ProcessGuard,
    runRole: () => release.promise,
  });
  f.internal.schedule = async () => {};
  const running = f.run();
  f.onCleanup(async () => {
    release.resolve();
    f.supervisor.stop(0, "normal_exit");
    await running.catch(() => {});
  });
  await ready.promise;
  await f.internal.launch("researcher");
  f.supervisor.stop(20, "user_stop");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const current = f.store.getResearch(f.s.research_id);
  const before = performance.now();
  f.supervisor.stop(20, "normal_exit");
  await running;
  expect(performance.now() - before).toBeLessThan(500);
  expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeNull();
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, current.supervisor_instance_id!),
    )?.exit?.reason,
  ).toBe("normal_exit");
  release.resolve();
});

it("blocks new research operations immediately once shutdown starts", async () => {
  const f = await supervisorFixture();
  f.supervisor.stop();
  for (const method of [
    "launch",
    "request_review",
    "begin_evaluation",
    "refresh",
  ])
    await expect(f.internal.dispatch(method, method, {})).rejects.toThrow(
      "shutting down",
    );
});

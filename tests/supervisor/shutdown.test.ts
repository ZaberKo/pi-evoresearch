import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";
import { patchWorker } from "../support/worker-state.js";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import type { Evaluation } from "../../src/protocol/index.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import { Supervisor } from "../../src/supervisor/main.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { workerFixture } from "../support/research.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "stops after a real database failure inside a role RPC (wrapped: %s)",
  async (wrapped) => {
    const ready = deferred<void>();
    const f = await supervisorFixture({
      onReady: () => ready.resolve(),
      shellGuard: { close: async () => {} } as unknown as ProcessGuard,
      runRole: async ({ signal }) => {
        await new Promise<void>((resolve) =>
          signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    });
    f.internal.schedule = async () => {};
    const running = f.run();
    await ready.promise;
    await f.internal.launch("researcher");
    const runtime = f.store.metadata<RoleRuntime>(
      "runtime:" + f.s.research_id + ":researcher",
    )!;
    f.store.db.exec(
      "CREATE TRIGGER reject_failure BEFORE UPDATE ON researches WHEN json_extract(NEW.data, '$.researcher_status')='failed' BEGIN SELECT RAISE(ABORT, 'Cannot persist role outcome'); END",
    );
    if (wrapped) {
      const mutate = f.store.mutate.bind(f.store);
      vi.spyOn(f.store, "mutate").mockImplementation((...args) => {
        try {
          return mutate(...args);
        } catch (error) {
          throw new DrizzleQueryError("update researches", [], error as Error);
        }
      });
    }
    f.store.enqueue(
      f.s.research_id,
      "supervisor",
      "failed",
      {
        actor: {
          role: "researcher",
          token: runtime.token,
          nonce: runtime.nonce,
        },
        error: "Original provider error",
      },
      "failed-rpc",
    );
    await running;
    const research = f.store.getResearch(f.s.research_id);
    expect(research).toMatchObject({
      status: "stopped",
      supervisor_pid: null,
      last_error: {
        source: "supervisor",
        operation: "dispatch",
        message: "Cannot persist role outcome",
      },
    });
    expect(f.store.response("failed-rpc")?.error).toContain(
      wrapped
        ? "Failed query: update researches"
        : "Cannot persist role outcome",
    );
    expect(
      f.store.metadata<SupervisorRun>(
        supervisorRunKey(f.s.research_id, research.supervisor_instance_id!),
      )?.exit?.reason,
    ).toBe("supervisor_error");
  },
);

it.each([false, true])(
  "bounds a queued RPC storage failure during user-stop cleanup (host exit: %s)",
  async (hostExit) => {
    const ready = deferred<void>();
    const f = await supervisorFixture({
      onReady: () => ready.resolve(),
      shellGuard: { close: async () => {} } as unknown as ProcessGuard,
      runRole: async () => {},
    });
    f.internal.schedule = async () => {};
    const running = f.run();
    await ready.promise;
    f.store.db.exec(
      "CREATE TRIGGER reject_final_rpc BEFORE UPDATE ON rpc_calls WHEN NEW.id='final-rpc' AND NEW.finished_at IS NOT NULL AND NEW.error_code<>'request_cancelled' BEGIN SELECT RAISE(ABORT, 'Cannot confirm durable RPC'); END",
    );
    f.onCleanup(() => {
      f.store.db.exec("DROP TRIGGER reject_final_rpc");
    });
    f.store.enqueue(f.s.research_id, "supervisor", "session", {}, "final-rpc");
    const before = performance.now();
    let settled = false;
    void running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    f.supervisor.stop(hostExit ? 500 : 30, "user_stop");
    if (hostExit) {
      await vi.waitFor(() =>
        expect(
          f.store.getResearch(f.s.research_id).last_error?.message,
        ).toContain("Cannot confirm durable RPC"),
      );
      f.supervisor.stop(0, "normal_exit");
    }
    await vi.waitFor(() => expect(settled).toBe(true), {
      timeout: 1000,
      interval: 20,
    });
    await running;
    expect(performance.now() - before).toBeLessThan(500);
    const research = f.store.getResearch(f.s.research_id);
    expect(research).toMatchObject({
      status: "stopped",
      supervisor_pid: null,
      last_error: { source: "supervisor", operation: "dispatch" },
    });
    expect(research.last_error?.message).toContain(
      "Cannot confirm durable RPC",
    );
    expect(
      f.store
        .events(f.s.research_id, 0)
        .filter((event) => event.type === "supervisor_error"),
    ).toHaveLength(1);
    expect(f.store.response("final-rpc")).toMatchObject({
      error_code: "request_cancelled",
    });
    expect(
      f.store.metadata<SupervisorRun>(
        supervisorRunKey(f.s.research_id, research.supervisor_instance_id!),
      )?.exit?.reason,
    ).toBe("supervisor_error");
  },
);

it.each([false, true])(
  "retains a run failure when recording it is transiently rejected (deadline expired: %s)",
  async (deadlineExpired) => {
    const f = await supervisorFixture({
      shellGuard: { close: async () => {} } as unknown as ProcessGuard,
      runRole: async () => {},
    });
    let recordAttempts = 0;
    f.store.db.function("reject_first_fatal_record", () => {
      if (++recordAttempts !== 1) return 0;
      if (deadlineExpired) f.supervisor.stop(0, "normal_exit");
      return 1;
    });
    f.store.db.exec(
      "CREATE TRIGGER reject_listening BEFORE UPDATE ON researches WHEN json_extract(NEW.data, '$.supervisor_url') IS NOT NULL AND json_extract(OLD.data, '$.supervisor_url') IS NULL BEGIN SELECT RAISE(ABORT, 'Cannot persist Supervisor URL'); END; CREATE TRIGGER reject_fatal_once BEFORE UPDATE ON researches WHEN json_extract(NEW.data, '$.last_error.source')='supervisor' AND reject_first_fatal_record()=1 BEGIN SELECT RAISE(ABORT, 'Cannot record Supervisor error once'); END",
    );
    f.onCleanup(() => {
      f.store.db.exec(
        "DROP TRIGGER reject_listening; DROP TRIGGER reject_fatal_once",
      );
    });
    await expect(f.run()).rejects.toThrow("Cannot persist Supervisor URL");
    expect(recordAttempts).toBeGreaterThan(1);
    const research = f.store.getResearch(f.s.research_id);
    expect(research).toMatchObject({
      status: "stopped",
      supervisor_pid: null,
      last_error: {
        source: "supervisor",
        operation: "run",
        message: "Cannot persist Supervisor URL",
      },
    });
    expect(
      f.store
        .events(f.s.research_id, 0)
        .filter((event) => event.type === "supervisor_error"),
    ).toHaveLength(1);
  },
);

it("pauses after an unexpected Researcher exit without stopping its Supervisor", async () => {
  const f = await supervisorFixture({ runRole: async () => {} });
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "failed" });
  await f.internal.launch("researcher");
  const runtime = f.store.metadata<RoleRuntime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
  await vi.waitFor(() => expect(f.internal.hasRoleTask(runtime)).toBe(false));
  await f.internal.schedule();
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "paused",
    pause_reason: "researcher_error",
    researcher_status: "failed",
    last_error: { source: "researcher", operation: "run" },
  });
  expect(() => f.supervisor.service.resume("explicit-recovery")).not.toThrow();
});

it.each([null, "user", "researcher_error"] as const)(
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
    expect(f.store.getResearch(f.s.research_id)).toMatchObject({
      researcher_status: "starting",
      supervisor_instance_id: expect.any(String),
      supervisor_pid: process.pid,
    });
    f.supervisor.stop(100, "user_stop");
    await running;
    const research = f.store.getResearch(f.s.research_id);
    expect(research.status).toBe("stopped");
    expect(research.pause_reason).toBe(reason);
    const run = f.store.metadata<SupervisorRun>(
      supervisorRunKey(research.research_id, research.supervisor_instance_id!),
    );
    expect(run?.exit?.reason).toBe("user_stop");
    const snapshot = f.store.snapshot(research.research_id);
    expect(snapshot.timing.stopped_at).toBe(Date.parse(run!.exit!.recorded_at));
    expect(snapshot.timing.stopped_at).toBeGreaterThanOrEqual(
      research.created_at,
    );
    expect(run).not.toHaveProperty("state");
    expect(run).not.toHaveProperty("supervisor_instance_id");
  },
);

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
        code_commit: f.s.baseline.commit,
        output_commit: null,
        archive_error: null,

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
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.run();
  await ready.promise;
  const address = f.store.getResearch(f.s.research_id).supervisor_url!;
  const failure = new Error("injected write failure");
  vi.spyOn(f.store, "saveWorker").mockImplementation(() => {
    throw failure;
  });
  f.supervisor.stop(0);
  await expect(running).rejects.toBe(failure);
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

it.each([
  { label: "an Error", original: new Error("injected run failure") },
  { label: "undefined", original: undefined },
])("preserves $label when shutdown also fails", async ({ original }) => {
  const f = await supervisorFixture({
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  const shutdown = new Error("injected shutdown failure");
  vi.spyOn(
    ResearchService.prototype,
    "reconcileExecutions",
  ).mockRejectedValueOnce(original);
  vi.spyOn(f.store, "saveWorker").mockImplementationOnce(() => {
    throw shutdown;
  });
  const failure = await f.run().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty("cause", original);
  expect((failure as Error).message).toBe(
    (original?.message ?? "undefined") +
      "\n\nSupervisor shutdown failed: " +
      shutdown.message,
  );
  const events = f.store.events(f.s.research_id, 0);
  const runFailure = events.find((event) => event.type === "supervisor_error")!;
  expect(runFailure).toBeDefined();
  expect(
    f.store.snapshot(f.s.research_id, runFailure.seq).research.last_error,
  ).toMatchObject({
    operation: "run",
    message: original?.message ?? "undefined",
  });
  expect(
    events.some((event) => event.type === "supervisor_shutdown_failed"),
  ).toBe(true);
  // The persisted field still describes the latest failure, independent of cause.
  expect(f.store.getResearch(f.s.research_id).last_error).toMatchObject({
    operation: "shutdown",
    message: shutdown.message,
  });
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

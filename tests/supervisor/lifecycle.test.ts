import { patchWorker } from "../support/worker-state.js";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as processIdentities from "../../src/process/identity.js";
import { processIdentity } from "../../src/process/identity.js";
import { inspectProcess } from "../../src/process/state.js";
import type { Evaluation } from "../../src/protocol/index.js";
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
import { ResearchService } from "../../src/supervisor/service.js";
import { reference } from "../../src/pi/context.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import {
  deferred,
  researchFixture,
  supervisorFixture,
  workerFixture,
} from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it("stops the owner if it cannot record a role failure", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
    runRole: async () => {
      throw new Error("insufficient_quota");
    },
  });
  f.internal.schedule = async () => {};
  const running = f.run();
  await ready.promise;
  vi.spyOn(
    f.supervisor.service.lifecycle,
    "researcherFailed",
  ).mockImplementationOnce(() => {
    throw new Error("Cannot persist role outcome");
  });
  await f.internal.launch("researcher");
  await running;
  const research = f.store.getResearch(f.s.research_id);
  expect(research).toMatchObject({
    status: "stopped",
    supervisor_pid: null,
    last_error: {
      source: "supervisor",
      operation: "role_lifecycle",
      message: "Cannot persist role outcome",
    },
  });
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, research.supervisor_instance_id!),
    )?.exit?.reason,
  ).toBe("supervisor_error");
});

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
    const runtime = f.store.metadata<
      import("../../src/supervisor/main.js").Runtime
    >("runtime:" + f.s.research_id + ":researcher")!;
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

it("keeps validation errors in the RPC without stopping its owner", async () => {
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
  const runtime = f.store.metadata<
    import("../../src/supervisor/main.js").Runtime
  >("runtime:" + f.s.research_id + ":researcher")!;
  f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "researcher_activity",
    {
      actor: {
        role: "researcher",
        token: runtime.token,
        nonce: runtime.nonce,
      },
      status: "invalid",
    },
    "invalid-activity",
  );
  await vi.waitFor(() =>
    expect(f.store.response("invalid-activity")).toMatchObject({
      error: "Invalid Researcher activity status",
      error_code: "invalid_request",
    }),
  );
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "running",
    supervisor_pid: process.pid,
    last_error: null,
  });
  f.supervisor.stop(100, "user_stop");
  await running;
});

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

it("retries the first fatal record after a transient database write refusal", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
    runRole: async () => {},
  });
  f.internal.schedule = async () => {};
  const running = f.run();
  await ready.promise;
  let recordAttempts = 0;
  f.store.db.function("reject_first_fatal_record", () =>
    ++recordAttempts === 1 ? 1 : 0,
  );
  f.store.db.exec(
    "CREATE TRIGGER reject_final_rpc BEFORE UPDATE ON rpc_calls WHEN NEW.id='final-rpc' AND NEW.finished_at IS NOT NULL AND NEW.error_code<>'request_cancelled' BEGIN SELECT RAISE(ABORT, 'Cannot confirm durable RPC'); END; CREATE TRIGGER reject_fatal_once BEFORE UPDATE ON researches WHEN json_extract(NEW.data, '$.last_error.source')='supervisor' AND reject_first_fatal_record()=1 BEGIN SELECT RAISE(ABORT, 'Cannot record Supervisor error once'); END",
  );
  f.onCleanup(() => {
    f.store.db.exec(
      "DROP TRIGGER reject_final_rpc; DROP TRIGGER reject_fatal_once",
    );
  });
  f.store.enqueue(f.s.research_id, "supervisor", "session", {}, "final-rpc");
  f.supervisor.stop(100, "user_stop");
  await running;
  expect(recordAttempts).toBeGreaterThan(1);
  const research = f.store.getResearch(f.s.research_id);
  expect(research.last_error).toMatchObject({
    source: "supervisor",
    operation: "dispatch",
  });
  expect(research.last_error?.message).toContain("Cannot confirm durable RPC");
  expect(research.last_error?.message).not.toContain(
    "Cannot record Supervisor error once",
  );
  expect(
    f.store
      .events(f.s.research_id, 0)
      .filter((event) => event.type === "supervisor_error"),
  ).toHaveLength(1);
});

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

it("drains a queued final session after its role and command guard have exited", async () => {
  const ready = deferred<void>();
  const scheduleEntered = deferred<void>();
  const releaseSchedule = deferred<void>();
  let actor: Pick<RunnerOptions, "token" | "nonce"> | undefined;
  let finalSession: ReturnType<typeof reference> | undefined;
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
    runRole: async (options) => {
      actor = options;
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener(
          "abort",
          () => {
            f.store.enqueue(
              f.s.research_id,
              "supervisor",
              "session",
              {
                actor: { role: "researcher", ...actor },
                session: finalSession,
              },
              "final-session-before-exit",
            );
            resolve();
          },
          { once: true },
        ),
      );
    },
  });
  f.onCleanup(() => releaseSchedule.resolve());
  f.internal.schedule = async () => {
    scheduleEntered.resolve();
    await releaseSchedule.promise;
  };
  const running = f.run();
  await ready.promise;
  await scheduleEntered.promise;
  await mkdir(f.s.directory, { recursive: true });
  await f.internal.launch("researcher");
  const manager = SessionManager.create(
    f.s.directory,
    join(f.root, "agent", "sessions"),
  );
  manager.appendMessage({
    role: "user",
    content: "Initial usable context",
    timestamp: Date.now(),
  });
  const initialSession = reference(manager);
  await f.internal.dispatch("initial-session", "session", {
    actor: { role: "researcher", ...actor },
    session: initialSession,
  });
  manager.appendMessage(fauxAssistantMessage("Final cancellation evidence"));
  finalSession = reference(manager);
  f.supervisor.stop(100, "user_stop");
  const runtime = f.store.metadata<
    import("../../src/supervisor/main.js").Runtime
  >("runtime:" + f.s.research_id + ":researcher")!;
  await vi.waitFor(async () =>
    expect(await f.internal.alive(runtime)).toBe(false),
  );
  releaseSchedule.resolve();
  await running;
  expect(f.store.response("final-session-before-exit")).toMatchObject({
    error: null,
  });
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "stopped",
    researcher_session: finalSession,
  });
  expect(finalSession.leaf_id).not.toBe(initialSession.leaf_id);
});

it("upgrades a user stop after real execution reconciliation storage failure", async () => {
  const ready = deferred<void>();
  const entered = deferred<void>();
  const releaseSchedule = deferred<void>();
  const releaseGuard = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: {
      close: () => releaseGuard.promise,
    } as unknown as ProcessGuard,
    runRole: async () => {},
  });
  f.onCleanup(() => {
    releaseSchedule.resolve();
    releaseGuard.resolve();
  });
  f.internal.schedule = async () => {
    entered.resolve();
    await releaseSchedule.promise;
  };
  const running = f.run();
  let settled = false;
  const outcome = running.then(
    () => {
      settled = true;
      return undefined;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  await ready.promise;
  await entered.promise;
  const directory = join(f.root, "run-1");
  f.store.mutate(f.s.research_id, "evaluation_fixture", (m) => {
    f.store.saveEvaluation(m, {
      evaluation_id: "closing-evaluation",
      research_id: f.s.research_id,
      worker_id: f.w.worker_id,
      run_number: 1,
      output_directory: directory,
      code_commit: f.w.parent_commit,
      output_commit: null,
      archive_error: null,
      command: "echo test",
      status: "running",
      created_at: Date.now(),
      finished_at: null,
      pid: 999999999,
      process_start_identity: "fixture",
      exit_code: null,
      metrics: null,
      log_path: join(directory, "execution.log"),
      error: null,
    });
  });
  f.store.db.exec(
    "CREATE TRIGGER reject_reconcile BEFORE UPDATE ON evaluations WHEN NEW.id='closing-evaluation' AND instr(json_extract(NEW.data, '$.error'), 'Execution process has exited')>0 BEGIN SELECT RAISE(ABORT, 'Cannot reconcile execution'); END",
  );
  f.onCleanup(() => {
    f.store.db.exec("DROP TRIGGER reject_reconcile");
  });
  const before = performance.now();
  f.supervisor.stop(30, "user_stop");
  releaseSchedule.resolve();
  await vi.waitFor(() => expect(settled).toBe(true), {
    timeout: 1000,
    interval: 20,
  });
  expect(await outcome).toMatchObject({
    message: "Cannot reconcile execution",
  });
  expect(performance.now() - before).toBeLessThan(500);
  const research = f.store.getResearch(f.s.research_id);
  expect(research).toMatchObject({
    status: "stopped",
    supervisor_pid: null,
    last_error: {
      source: "supervisor",
      operation: "run",
      message: "Cannot reconcile execution",
    },
  });
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, research.supervisor_instance_id!),
    )?.exit?.reason,
  ).toBe("supervisor_error");
});

it("retains a user stop after ordinary run cancellation", async () => {
  const ready = deferred<void>();
  const entered = deferred<void>();
  const releaseSchedule = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
    runRole: async () => {},
  });
  f.onCleanup(() => releaseSchedule.resolve());
  f.internal.schedule = async () => {
    entered.resolve();
    await releaseSchedule.promise;
  };
  const cancelled = new DOMException(
    "Command cancelled while shutting down",
    "AbortError",
  );
  const running = f.run();
  const outcome = running.catch((error: unknown) => error);
  await ready.promise;
  await entered.promise;
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockRejectedValueOnce(
    cancelled,
  );
  f.supervisor.stop(30, "user_stop");
  releaseSchedule.resolve();
  expect(await outcome).toBe(cancelled);
  const research = f.store.getResearch(f.s.research_id);
  expect(research).toMatchObject({ status: "stopped", last_error: null });
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, research.supervisor_instance_id!),
    )?.exit?.reason,
  ).toBe("user_stop");
});

it("pauses after an unexpected Researcher exit without stopping its Supervisor", async () => {
  const f = await supervisorFixture({ runRole: async () => {} });
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "failed" });
  await f.internal.launch("researcher");
  const runtime = f.store.metadata<
    import("../../src/supervisor/main.js").Runtime
  >("runtime:" + f.s.research_id + ":researcher")!;
  await vi.waitFor(async () =>
    expect(await f.internal.alive(runtime)).toBe(false),
  );
  await f.internal.schedule();
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "paused",
    pause_reason: "researcher_failed",
    researcher_status: "failed",
    last_error: { source: "researcher", operation: "run" },
  });
  expect(() => f.supervisor.service.resume("explicit-recovery")).not.toThrow();
});

it.each([null, "user", "budget", "researcher_failed"] as const)(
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

it("rejects a role launch when shutdown starts during its previous-owner probe", async () => {
  const f = await supervisorFixture({ runRole: async () => {} });
  await f.internal.launch("researcher");
  const key = "runtime:" + f.s.research_id + ":researcher";
  const previous =
    f.store.metadata<import("../../src/supervisor/main.js").Runtime>(key)!;
  await vi.waitFor(async () =>
    expect(await f.internal.alive(previous)).toBe(false),
  );
  const entered = deferred<void>();
  const release = deferred<void>();
  vi.spyOn(f.internal, "alive").mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return false;
  });
  f.onCleanup(() => release.resolve());
  const issueToken = vi.spyOn(f.store, "issueToken");
  const launching = f.internal.launch("researcher");
  await entered.promise;
  f.supervisor.stop(0);
  release.resolve();
  await expect(launching).rejects.toThrow("shutting down");
  expect(issueToken).not.toHaveBeenCalled();
  expect(
    f.store.metadata<import("../../src/supervisor/main.js").Runtime>(key)
      ?.nonce,
  ).toBe(previous.nonce);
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

import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ProcessGuard } from "../../src/resources/process-guard.js";

import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { reference } from "../../src/pi/context.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";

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
  const runtime = f.store.metadata<RoleRuntime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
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
  const runtime = f.store.metadata<RoleRuntime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
  await vi.waitFor(() => expect(f.internal.hasRoleTask(runtime)).toBe(false));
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

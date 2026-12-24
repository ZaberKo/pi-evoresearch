import { readRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { patchWorker } from "../support/worker-state.js";
import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { Evaluation } from "../../src/protocol/index.js";
import type { ResearchSession } from "../../src/pi/session.js";
import { processIdentity } from "../../src/process/identity.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "cancels only the requested Worker and its Reviewer, waiting for their exit (started=%s)",
  async (started) => {
    const drain = deferred<void>();
    const roles: RunnerOptions[] = [];
    const f = await supervisorFixture({
      runRole: async (options) => {
        roles.push(options);
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
        if (options.workerId) await drain.promise;
      },
    });
    await f.internal.launch("researcher");
    if (started) {
      patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
      await f.internal.launch("worker", f.w.worker_id);
      f.supervisor.service.startReview(
        f.w.worker_id,
        { commit: f.w.parent_commit },
        "review-round",
        "reviewer-one",
      );
      await f.internal.launch("reviewer", f.w.worker_id, "review-round", {
        commit: f.w.parent_commit,
      });
    }
    const researcher = roles.find((role) => role.role === "researcher")!;
    const actor = {
      role: "researcher",
      token: researcher.token,
      nonce: researcher.nonce,
    };
    try {
      const response = await f.internal.dispatch("stop-worker", "stop_worker", {
        actor,
        worker_id: f.w.worker_id,
        reason: "Another experiment disproved the premise",
      });
      expect(response).toMatchObject({
        status: started ? "cancelling" : "cancelled",
      });
      if (started)
        expect(response).toMatchObject({
          message: expect.stringContaining("Cancellation requested"),
        });
      else expect(response).not.toHaveProperty("message", expect.any(String));
      expect(researcher.signal!.aborted).toBe(false);
      for (const role of roles.filter((role) => role.workerId))
        expect(role.signal!.aborted).toBe(true);
      if (started) {
        expect(
          f.store
            .messages(f.s.research_id)
            .filter((m) => m.worker_id === f.w.worker_id),
        ).toEqual([]);
        const worker = roles.find((role) => role.role === "worker")!;
        await expect(
          f.internal.dispatch("late-action", "request_review", {
            actor: {
              role: "worker",
              token: worker.token,
              nonce: worker.nonce,
              worker_id: f.w.worker_id,
            },
          }),
        ).rejects.toThrow("being cancelled");
        drain.resolve();
        await vi.waitFor(async () => {
          await f.internal.cancelWorker(
            f.store.worker(f.s.research_id, f.w.worker_id),
          );
          expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
            "cancelled",
          );
        });
        expect(f.store.reviews(f.s.research_id, f.w.worker_id)[0]?.status).toBe(
          "interrupted",
        );
      }
      await f.internal.dispatch("stop-worker", "stop_worker", {
        actor,
        worker_id: f.w.worker_id,
        reason: "Another experiment disproved the premise",
      });
      expect(
        f.store
          .messages(f.s.research_id)
          .filter((m) => m.kind === "worker_cancelled"),
      ).toHaveLength(1);
    } finally {
      drain.resolve();
      f.supervisor.stop();
    }
  },
);

it("supports injected role runners with independent nonces and cancels all together", async () => {
  const started: RunnerOptions[] = [];
  const settled: Promise<void>[] = [];
  const sessions = new Map<string, ResearchSession>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      started.push(options);
      const handle = {} as ResearchSession;
      sessions.set(options.role, handle);
      options.onSession?.(handle);
      const done = new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      settled.push(done);
      await done;
      options.onSession?.(undefined);
    },
  });
  await f.internal.launch("researcher");
  await f.internal.launch("worker", f.w.worker_id);
  expect(started).toHaveLength(2);
  expect(new Set(started.map((o) => o.nonce)).size).toBe(2);
  expect(f.supervisor.getSession()).toBe(sessions.get("researcher"));
  expect(f.supervisor.getSession(f.w.worker_id)).toBe(sessions.get("worker"));
  const researcher = readRoleRuntime(f.store, f.s.research_id, "researcher")!;
  const child = readRoleRuntime(f.store, f.s.research_id, f.w.worker_id)!;
  expect(researcher).toMatchObject({ pid: process.pid });
  expect(child).toMatchObject({ pid: process.pid });
  expect(
    f.internal.hasRoleTask({ ...researcher, nonce: "retired-session" }),
  ).toBe(false);
  expect(f.internal.hasRoleTask(researcher)).toBe(true);
  f.supervisor.stop();
  expect(started.every((o) => o.signal!.aborted)).toBe(true);
  await Promise.all(settled);
  await vi.waitFor(() => expect(f.supervisor.getSession()).toBeUndefined());
  await expect(f.internal.launch("researcher")).rejects.toThrow(
    "shutting down",
  );
});

it("registers injected sessions by their tracked nonce and process identity", async () => {
  const ready = deferred<RunnerOptions>();
  const finished = deferred<void>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      ready.resolve(options);
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      finished.resolve();
    },
  });
  await f.internal.launch("researcher");
  const options = await ready.promise;
  const args = {
    actor: {
      role: "researcher",
      token: options.token,
      nonce: options.nonce,
    },
    pid: process.pid,
    process_start_identity: await processIdentity(process.pid),
  };
  await expect(
    f.internal.dispatch("register", "register", args),
  ).resolves.toBeDefined();
  await expect(
    f.internal.dispatch("wrong", "register", {
      ...args,
      actor: { ...args.actor, nonce: "not-launched" },
    }),
  ).rejects.toThrow("stale");
  f.supervisor.stop();
  await finished.promise;
});

it("does not let a failed role cancel a different running role", async () => {
  const active = deferred<void>();
  let workerSignal: AbortSignal | undefined;
  const f = await supervisorFixture({
    runRole: async (options) => {
      if (options.role === "researcher")
        throw new Error("provider exhausted retries");
      workerSignal = options.signal;
      active.resolve();
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    },
  });
  await f.internal.launch("worker", f.w.worker_id);
  await active.promise;
  await f.internal.launch("researcher");
  await vi.waitFor(() =>
    expect(f.store.getResearch(f.s.research_id).researcher_status).toBe(
      "failed",
    ),
  );
  expect(workerSignal!.aborted).toBe(false);
  f.supervisor.stop();
  await vi.waitFor(async () => {
    const runtime = readRoleRuntime(f.store, f.s.research_id, f.w.worker_id)!;
    expect(f.internal.hasRoleTask(runtime)).toBe(false);
  });
});

it("allows a failed Worker's current nonce to finalize its experiment but forbids new work and stale cleanup", async () => {
  const drain = deferred<void>();
  const ready = deferred<RunnerOptions>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      ready.resolve(options);
      await drain.promise;
    },
  });
  f.onCleanup(() => drain.resolve());
  await f.internal.launch("worker", f.w.worker_id);
  const options = await ready.promise;
  const actor = {
    role: "worker" as const,
    worker_id: f.w.worker_id,
    token: options.token,
    nonce: options.nonce,
  };
  const evaluation: Evaluation = {
    evaluation_id: "cleanup-experiment",
    research_id: f.s.research_id,
    worker_id: f.w.worker_id,
    run_number: 1,
    output_directory: join(f.w.experiment_path, "run-1"),
    code_commit: f.w.parent_commit,
    output_commit: null,
    archive_error: null,
    command: "run experiment",
    status: "starting",
    created_at: Date.now(),
    finished_at: null,
    pid: null,
    process_start_identity: null,
    exit_code: null,
    metrics: null,
    log_path: join(f.w.experiment_path, "run-1", "execution.log"),
    error: null,
  };
  f.store.mutate(f.s.research_id, "active-experiment", (m) => {
    f.store.saveEvaluation(m, evaluation);
    f.store.saveWorker(m, { ...f.w, status: "evaluating" });
  });
  vi.spyOn(f.supervisor.operations, "pump").mockImplementation(() => {});
  const pending = expect(
    options.submit("pending-experiment", "begin_evaluation", {
      actor,
      worker_id: f.w.worker_id,
      command: "pending experiment",
    }),
  ).rejects.toMatchObject({ code: "request_cancelled" });
  await f.internal.dispatch("worker-failed", "failed", {
    actor,
    error: "API request failed",
  });
  expect(options.signal!.aborted).toBe(true);
  expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
  expect(f.store.getResearch(f.s.research_id).status).toBe("running");

  for (const method of ["begin_evaluation", "request_review", "complete"])
    await expect(
      f.internal.dispatch("no-new-" + method, method, {
        actor,
        worker_id: f.w.worker_id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  f.onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  const identity = (await processIdentity(child.pid!))!;
  expect(identity).toBeTruthy();
  await expect(
    f.internal.dispatch("late-process-registration", "evaluation_process", {
      actor,
      evaluation_id: evaluation.evaluation_id,
      pid: child.pid,
      process_start_identity: identity,
    }),
  ).resolves.toMatchObject({ result: { status: "running", pid: child.pid } });
  child.kill();
  await exited;
  await expect(
    f.internal.dispatch("late-experiment-finish", "finish_evaluation", {
      actor,
      evaluation_id: evaluation.evaluation_id,
      exit_code: null,
      error: "Execution stopped during Worker cleanup",
    }),
  ).resolves.toMatchObject({
    result: { status: "failed", finished_at: expect.any(Number) },
  });
  expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
  await expect(
    f.internal.dispatch("late-admission-cancel", "cancel_evaluation_request", {
      actor,
      worker_id: f.w.worker_id,
      begin_request_id: "pending-experiment",
    }),
  ).resolves.toEqual({
    cancelled: true,
    begin_request_id: "pending-experiment",
  });
  await pending;

  for (const method of [
    "finish_evaluation",
    "evaluation_process",
    "cancel_evaluation_request",
  ])
    await expect(
      f.internal.dispatch("stale-" + method, method, {
        actor: { ...actor, nonce: "retired-runtime" },
        evaluation_id: evaluation.evaluation_id,
        worker_id: f.w.worker_id,
        begin_request_id: "pending-experiment",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
});

it("records a Worker crash once and aborts only its pending Reviewer", async () => {
  let crash!: (error: Error) => void;
  const roles: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      roles.push(options);
      if (options.role === "worker")
        return new Promise<void>((_resolve, reject) => {
          crash = reject;
        });
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    },
  });
  await f.internal.launch("researcher");
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
  await f.internal.launch("worker", f.w.worker_id);
  f.supervisor.service.startReview(
    f.w.worker_id,
    { commit: f.w.parent_commit },
    "orphan-review",
    "reviewer-one",
  );
  await f.internal.launch("reviewer", f.w.worker_id, "orphan-review", {
    commit: f.w.parent_commit,
  });
  crash(new Error("Agent process exited unexpectedly (SIGKILL)"));
  await vi.waitFor(() =>
    expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "failed",
    ),
  );
  expect(roles.find((role) => role.role === "reviewer")!.signal!.aborted).toBe(
    true,
  );
  expect(
    roles.find((role) => role.role === "researcher")!.signal!.aborted,
  ).toBe(false);
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    last_error: { operation: "worker_exit" },
  });
  const notices = f.store
    .messages(f.s.research_id)
    .filter((message) => message.kind === "worker_problem");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ mode: "queue" });
  expect(notices[0]!.text).toContain("SIGKILL");
  f.supervisor.stop();
});

it("cancels pending role commands after a crash without deleting queued human input", async () => {
  const failure = deferred<void>();
  const ready = deferred<RunnerOptions>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      ready.resolve(options);
      await failure.promise;
      throw new Error("Researcher crashed");
    },
  });
  await f.internal.launch("researcher");
  const original = await ready.promise;
  original.compactRequests!.set("old-compact", "instructions");
  f.supervisor.service.message(
    "Continue when available",
    "queue",
    "human-input",
  );
  failure.resolve();
  await vi.waitFor(() =>
    expect(f.supervisor.service.research().researcher_status).toBe("failed"),
  );
  expect(original.compactRequests!.size).toBe(0);
  expect(
    f.store
      .messages(f.s.research_id, true)
      .some((m) => m.text === "Continue when available"),
  ).toBe(true);
});

it("shares LLM capacity across role channels and withdraws pending requests on pause", async () => {
  const roles: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      roles.push(options);
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    },
  });
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
  await f.internal.launch("researcher");
  await f.internal.launch("worker", f.w.worker_id);
  const researcher = roles[0]!;
  const worker = roles[1]!;
  const submit = (owner: RunnerOptions, method: string, id: string) =>
    owner.submit(id, method, {
      actor: {
        role: owner.role,
        worker_id: owner.workerId,
        token: owner.token,
        nonce: owner.nonce,
      },
    });
  const counts = () => f.store.runtimeStatus(f.s.research_id).llm;
  const limit = f.s.config.effective.llm.max_concurrent_requests!;
  for (let i = 0; i < limit; i++)
    expect(await submit(researcher, "llm_acquire", String(i))).toBe(true);
  await submit(worker, "llm_release", "0");
  const queued = submit(worker, "llm_acquire", "0");
  expect(counts()).toMatchObject({ active: limit, queued: 1 });
  f.supervisor.service.pause();
  expect(await queued).toBe(false);
  expect(await submit(worker, "llm_acquire", "late")).toBe(false);
  expect(counts()).toMatchObject({ active: limit, queued: 0 });
  f.supervisor.service.resume();
  const resumed = submit(worker, "llm_acquire", "retry");
  await submit(researcher, "llm_release", "0");
  expect(await resumed).toBe(true);
  expect(counts()).toMatchObject({ active: limit, queued: 0 });
  f.supervisor.stop();
  await vi.waitFor(() =>
    expect(counts()).toMatchObject({ active: 0, queued: 0 }),
  );
});

it("detects a Reviewer exiting without a result after the initial scheduling pass", async () => {
  const reviewer = deferred<void>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      if (options.role === "reviewer") return reviewer.promise;
      await new Promise<void>((resolve) =>
        options.signal!.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
    },
  });
  const workerId = f.w.worker_id;
  patchWorker(f.supervisor.service, workerId, { status: "running" });
  await f.internal.launch("researcher");
  await f.internal.launch("worker", workerId);
  await f.internal.schedule();
  const allWorkers = vi.spyOn(f.store, "workers");
  f.supervisor.service.startReview(
    workerId,
    { commit: f.w.parent_commit },
    "round",
    "reviewer",
  );
  await f.internal.launch("reviewer", workerId, "round", {
    commit: f.w.parent_commit,
  });
  await f.internal.schedule();
  const runtime = () =>
    readRoleRuntime(f.store, f.s.research_id, "review:round")!;
  expect(runtime().done).toBeFalsy();
  reviewer.resolve();
  await vi.waitFor(() => expect(f.internal.hasRoleTask(runtime())).toBe(false));
  await f.internal.schedule();
  expect(runtime()).toMatchObject({
    done: true,
    error: "Reviewer exited before returning feedback",
  });
  const version = f.store.getResearch(f.s.research_id).state_version;
  await f.internal.schedule();
  expect(f.store.getResearch(f.s.research_id).state_version).toBe(version);
  expect(allWorkers).not.toHaveBeenCalled();
});

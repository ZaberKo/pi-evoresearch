import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { processIdentity } from "../../src/process/identity.js";
import { type Runtime } from "../../src/supervisor/main.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import type { ResearchSession } from "../../src/pi/session.js";
import { supervisorFixture, deferred } from "../support/supervisor.js";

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
      f.supervisor.service.updateWorker(f.w.worker_id, { status: "running" });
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
  const researcher = f.store.metadata<Runtime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
  const child = f.store.metadata<Runtime>(
    "runtime:" + f.s.research_id + ":" + f.w.worker_id,
  )!;
  expect(researcher).toMatchObject({ pid: process.pid });
  expect(child).toMatchObject({ pid: process.pid });
  expect(
    await f.internal.alive({ ...researcher, nonce: "retired-session" }),
  ).toBe(false);
  expect(await f.internal.alive(researcher)).toBe(true);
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
    const runtime = f.store.metadata<Runtime>(
      "runtime:" + f.s.research_id + ":" + f.w.worker_id,
    )!;
    expect(await f.internal.alive(runtime)).toBe(false);
  });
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
  f.supervisor.service.updateWorker(f.w.worker_id, { status: "running" });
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
  const f = await supervisorFixture({
    runRole: async () => {
      await failure.promise;
      throw new Error("Researcher crashed");
    },
  });
  await f.internal.launch("researcher");
  f.store.enqueue(f.s.research_id, "researcher", "compact", {}, "old-compact");
  f.supervisor.service.message(
    "Continue when available",
    "queue",
    "human-input",
  );
  failure.resolve();
  await vi.waitFor(() => {
    expect(f.store.response("old-compact")).toMatchObject({
      error_code: "request_cancelled",
      finished_at: expect.any(Number),
    });
  });
  expect(f.store.pending(f.s.research_id, "researcher")).toEqual([]);
  expect(
    f.store
      .messages(f.s.research_id, true)
      .some((m) => m.text === "Continue when available"),
  ).toBe(true);
});

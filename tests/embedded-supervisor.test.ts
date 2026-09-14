import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker, Evaluation } from "../src/protocol/index.js";
import { hash, processIdentity } from "../src/util.js";
import {
  Supervisor,
  type Runtime,
  type SupervisorOptions,
} from "../src/supervisor/main.js";
import type { RunnerOptions } from "../src/runner/main.js";
import type { ResearchSession } from "../src/pi/session.js";
import type { ProcessGuard } from "../src/resources/process-guard.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
    max_repairs: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_seq: 0,
    status: "running",
    pause_reason: null,
    accepted_proposals: 0,
    researcher_epoch: 0,
    researcher_session: null,
    researcher_status: "idle",
    address: null,
    instance_id: null,
    owner_pid: null,
    owner_start: null,
    last_error: null,
    limits,
    config: mergeConfig(),
    task: {
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_commit: commit,
      title: "Fixture",
      goal: "Minimize loss",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      scope: {
        allow: ["src/**", "evo-*/**"],
        deny: ["src/protected.ts"],
        description: "Edit only src and own records",
      },
      evaluation: {
        command: "node src/model.js",
        working_directory: ".",
        setup_commands: [],
        description: "fixed",
        pass_environment: [],
        inputs: [],
      },
      limits,
    },
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.task.base_commit,
    status: "queued",
    assignment: "# Proposal",
    assignment_hash: hash("# Proposal"),
    assignment_title: "Proposal",
    worktree: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    record_directory: "evo-" + workerId,
    created_at: Date.now(),
    completed_at: null,

    completed_seq: null,
    final_commit: null,
    candidate_commit: null,
    code_hash: null,
    report_path: null,
    metrics: null,
    session: null,
    source: {
      session: null,
      state_seq: 1,
      assignment_hash: hash("# Proposal"),
      config: s.config.effective,
    },
    repair_count: 0,
    error: null,
    runner_token: "test",
  };
}

async function fixture(options: SupervisorOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "evo-embedded-"));
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  const s = research(root);
  store.createResearch(s);
  const w = worker(s);
  w.runner_token = store.issueToken(s.research_id, "worker", w.worker_id);
  store.mutate(s.research_id, "worker_fixture", (m) => store.saveWorker(m, w));
  const supervisor = new Supervisor(store, s.research_id, options);
  const internal = supervisor as unknown as {
    launch(role: "researcher" | "worker", workerId?: string): Promise<void>;
    alive(runtime: Runtime): Promise<boolean>;
    dispatch(id: string, method: string, args: unknown): Promise<unknown>;
    schedule(): Promise<void>;
  };
  cleanup.push(async () => {
    supervisor.stop(0);
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, store, s, w, supervisor, internal };
}

it("runs concurrent role sessions in the host with independent nonces and cancels all together", async () => {
  const started: RunnerOptions[] = [];
  const settled: Promise<void>[] = [];
  const sessions = new Map<string, ResearchSession>();
  const f = await fixture({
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
  const researcher = f.store.setting<Runtime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
  const child = f.store.setting<Runtime>(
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

it("registers embedded sessions by the owned nonce and host identity instead of CLI arguments", async () => {
  const ready = deferred<RunnerOptions>();
  const finished = deferred<void>();
  const f = await fixture({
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
      epoch: f.s.researcher_epoch,
    },
    pid: process.pid,
    process_start: await processIdentity(process.pid),
    actual_model: null,
    actual_thinking: null,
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
  const f = await fixture({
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
    const runtime = f.store.setting<Runtime>(
      "runtime:" + f.s.research_id + ":" + f.w.worker_id,
    )!;
    expect(await f.internal.alive(runtime)).toBe(false);
  });
});

it("refuses a second live owner and releases ownership on normal host shutdown", async () => {
  const ready = deferred<void>();
  const close = vi.fn(async () => {});
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close } as unknown as ProcessGuard,
  });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.supervisor.run();
  await ready.promise;
  const other = new Supervisor(f.store, f.s.research_id);
  await expect(other.run()).rejects.toThrow("already owned");
  expect(f.store.getResearch(f.s.research_id).owner_pid).toBe(process.pid);
  f.supervisor.stop(200);
  f.supervisor.stop(200);
  await running;
  expect(close).toHaveBeenCalledTimes(1);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    owner_pid: null,
    owner_start: null,
    address: null,
  });
});

it("records multiple interrupted Workers and executions before releasing the owner and HTTP server", async () => {
  const ready = deferred<void>();
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  for (const id of [f.w.worker_id, "other-worker"]) {
    f.store.mutate(f.s.research_id, "active_fixture", (m) => {
      const w = {
        ...(id === f.w.worker_id ? f.w : worker(f.s, id)),
        status: "evaluating" as const,
      };
      f.store.saveWorker(m, w);
      const e: Evaluation = {
        evaluation_id: "eval-" + id,
        research_id: f.s.research_id,
        worker_id: id,
        run_number: 1,
        output_directory: join(f.root, id),
        candidate_commit: f.s.task.base_commit,
        code_hash: "code",
        command: "test",
        status: "running",
        created_at: 1,
        ended_at: null,
        pid: null,
        process_start: null,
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
  const running = f.supervisor.run();
  await ready.promise;
  const address = f.store.getResearch(f.s.research_id).address!;
  f.supervisor.stop(0);
  await running;
  expect(f.store.workers(f.s.research_id).map((w) => w.status)).toEqual([
    "needs_decision",
    "needs_decision",
  ]);
  expect(f.store.evaluations(f.s.research_id).map((e) => e.status)).toEqual([
    "unknown",
    "unknown",
  ]);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    owner_pid: null,
    owner_start: null,
    address: null,
  });
  const seq = f.store.getResearch(f.s.research_id).state_seq;
  const current = f.store.snapshot(f.s.research_id, seq);
  f.store.mutate(f.s.research_id, "later", () => {});
  expect(f.store.snapshot(f.s.research_id, seq)).toEqual(current);
  await expect(fetch(address + "/api/meta")).rejects.toThrow();
});

it("closes the HTTP server and releases ownership even when interruption recording fails", async () => {
  const ready = deferred<void>();
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  f.supervisor.service.updateWorker(f.w.worker_id, { status: "running" });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.supervisor.run();
  await ready.promise;
  const address = f.store.getResearch(f.s.research_id).address!;
  vi.spyOn(f.store, "saveWorker").mockImplementation(() => {
    throw new Error("injected write failure");
  });
  f.supervisor.stop(0);
  await expect(running).rejects.toThrow("injected write failure");
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    owner_pid: null,
    address: null,
    last_error: "injected write failure",
  });
  await expect(fetch(address + "/api/meta")).rejects.toThrow();
});

it("bounds shutdown when a role ignores cancellation", async () => {
  const ready = deferred<void>();
  const started = deferred<void>();
  const never = deferred<void>();
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
    runRole: async () => {
      started.resolve();
      await never.promise;
    },
  });
  f.internal.schedule = async () => {};
  vi.spyOn(f.supervisor.service, "reconcileExecutions").mockResolvedValue([]);
  const running = f.supervisor.run();
  await ready.promise;
  await f.internal.launch("researcher");
  await started.promise;
  const before = Date.now();
  f.supervisor.stop(30);
  await running;
  expect(Date.now() - before).toBeLessThan(500);
  expect(f.store.getResearch(f.s.research_id).owner_pid).toBeNull();
  never.resolve();
});

it("blocks new research operations immediately once shutdown starts", async () => {
  const f = await fixture();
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

it("rejects a delayed research start even when host exit began before any research was registered", async () => {
  const { shutdownOwnedResearches, ensureOwnedResearch } = await import(
    "../src/supervisor/embedded.js"
  );
  await shutdownOwnedResearches(20);
  await expect(
    ensureOwnedResearch("/does-not-exist/state.sqlite", "abcdefghijkl"),
  ).rejects.toThrow("Pi is shutting down");
});

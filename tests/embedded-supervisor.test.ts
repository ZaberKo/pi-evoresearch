import { git } from "../src/git.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { getHostModules } from "../src/pi/host-modules.js";
import { requests } from "../src/store/schema.js";
import { resolve } from "node:path";
import { researchTask } from "../src/task/index.js";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import {
  finishResearchRun,
  researchOwnerState,
  reconcileStoppedResearch,
  supervisorRunKey,
  type SupervisorRun,
} from "../src/supervisor/lifecycle.js";
import { prepareResearchReload } from "../src/client.js";
import { ResearchService } from "../src/supervisor/service.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../src/supervisor/researcher-context.js";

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
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    api_address: null,
    instance_id: null,
    process_id: null,
    process_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig({ dashboard_port: 0 }),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
    runner_token: "test",
  };
}

async function fixture(options: SupervisorOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "evo-embedded-"));
  await git(root, ["init", "--quiet"]);
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  const s = research(root);
  store.createResearch(s);
  const w = worker(s);
  w.runner_token = store.issueToken(s.research_id, "worker", w.worker_id);
  store.mutate(s.research_id, "worker_fixture", (m) => store.saveWorker(m, w));
  const supervisor = new Supervisor(store, s.research_id, options);
  const internal = supervisor as unknown as {
    launch(
      role: "researcher" | "worker" | "reviewer",
      workerId?: string,
      requestId?: string,
      candidate?: { commit: string },
    ): Promise<void>;
    cancelWorker(worker: Worker): Promise<void>;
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

it.each([false, true])(
  "cancels only the requested Worker and its Reviewer, waiting for their exit (started=%s)",
  async (started) => {
    const drain = deferred<void>();
    const roles: RunnerOptions[] = [];
    const f = await fixture({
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
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  },
);

it("supports injected role runners with independent nonces and cancels all together", async () => {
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

it("registers injected sessions by their tracked nonce and process identity", async () => {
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
    },
    pid: process.pid,
    process_start: await processIdentity(process.pid),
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

it.each(["running", "paused"] as const)(
  "retries a failed Researcher after cleanup while preserving its %s Research state",
  async (status) => {
    const drain = deferred<void>();
    const started: RunnerOptions[] = [];
    const f = await fixture({
      runRole: async (options) => {
        started.push(options);
        if (
          options.role === "researcher" &&
          started.filter((o) => o.role === "researcher").length === 1
        )
          await drain.promise;
        else
          await new Promise<void>((resolve) => {
            if (options.signal!.aborted) resolve();
            else
              options.signal!.addEventListener("abort", () => resolve(), {
                once: true,
              });
          });
      },
    });
    await f.internal.launch("worker", f.w.worker_id);
    await f.internal.launch("researcher");
    await vi.waitFor(() => expect(started).toHaveLength(2));
    const first = started.find((options) => options.role === "researcher")!;
    const actor = {
      role: "researcher",
      token: first.token,
      nonce: first.nonce,
    };
    const source = {
      file_path: "/native/failed-researcher.jsonl",
      session_id: "old",
      leaf_id: "unfinished",
      branch_hash: "a".repeat(64),
    };
    f.store.mutate(f.s.research_id, "context_fixture", (m) => {
      m.research.researcher_session = source;
      m.research.worker_launches = 3;
      m.research.status = status;
      m.research.pause_reason = status === "paused" ? "budget" : null;
      if (status === "paused") m.research.limits.max_proposals = 3;
    });
    const beforeWorker = f.store.worker(f.s.research_id, f.w.worker_id);
    await f.internal.dispatch("failed-first", "failed", {
      actor,
      error: "provider exhausted retries",
    });
    await f.internal.schedule();
    expect(started).toHaveLength(2);
    const retry = f.supervisor.service.resume("retry-explicitly");
    const notice = f.store.messages(f.s.research_id).at(-1)!.text;
    expect(notice).toContain("Your conversation is restarting.");
    expect(notice).not.toContain("Research resumed.");
    expect(notice).toContain("provider exhausted retries");
    expect(f.supervisor.service.resume("retry-explicitly").duplicate).toBe(
      true,
    );
    expect(() => f.supervisor.service.resume("another-retry-click")).toThrow(
      "already rebuilding",
    );
    expect(f.supervisor.service.research()).toMatchObject({
      status,
      pause_reason: status === "paused" ? "budget" : null,
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      researcher_session: source,
      worker_launches: 3,
      last_error: null,
    });
    await f.internal.schedule();
    expect(started).toHaveLength(2);
    await f.internal.dispatch("late-failure", "failed", {
      actor,
      error: "late cleanup failure",
    });
    expect(f.supervisor.service.research().researcher_status).toBe(
      "refresh_pending",
    );
    expect(f.supervisor.service.research().state_version).toBe(retry.seq);
    drain.resolve();
    await vi.waitFor(async () => {
      const runtime = f.store.setting<Runtime>(
        "runtime:" + f.s.research_id + ":researcher",
      )!;
      expect(await f.internal.alive(runtime)).toBe(false);
    });
    await f.internal.schedule();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started[2]!.nonce).not.toBe(first.nonce);
    expect(f.supervisor.service.research()).toMatchObject({
      researcher_status: "starting",
      researcher_refresh_count: 0,
      researcher_session: null,
      worker_launches: 3,
    });
    expect(
      f.store.setting("researcher_context:" + f.s.research_id),
    ).toMatchObject({ kind: "retry", source });
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(
      beforeWorker,
    );
    expect(started[0]!.signal!.aborted).toBe(false);
    if (status === "paused") {
      const freshActor = {
        role: "researcher" as const,
        token: started[2]!.token,
        nonce: started[2]!.nonce,
      };
      await expect(
        f.supervisor.service.launch(
          null,
          "# New proposal",
          "Explore the assigned research direction",
          null,
          "must-remain-paused",
          freshActor,
        ),
      ).rejects.toMatchObject({ code: "paused" });
      expect(f.supervisor.service.research()).toMatchObject({
        status: "paused",
        pause_reason: "budget",
        worker_launches: 3,
        limits: { max_proposals: 3 },
      });
    }
    await expect(
      f.internal.dispatch("stale-failure", "failed", {
        actor,
        error: "old runtime",
      }),
    ).rejects.toThrow("stale");
    f.supervisor.stop();
  },
);

it.each(["running", "paused"] as const)(
  "keeps failed Researcher retries within the existing budget when Research is %s",
  async (status) => {
    const f = await fixture();
    f.store.mutate(f.s.research_id, "failed_with_budget", (m) => {
      m.research.status = status;
      m.research.researcher_status = "failed";
      m.research.last_error = {
        source: "researcher",
        operation: "run",
        occurred_at: new Date().toISOString(),
        message: "provider exhausted retries",
      };
      m.research.worker_launches = 2;
      m.research.limits.max_proposals = 2;
    });
    const task = structuredClone(researchTask(f.s));
    task.limits.max_proposals = 2;
    expect(() => f.supervisor.service.resume("retry-budget", task)).toThrow(
      "Increase or remove",
    );
    expect(f.supervisor.service.research().researcher_status).toBe("failed");
    task.limits.max_proposals = 3;
    f.supervisor.service.resume("retry-budget", task);
    const notice = f.store.messages(f.s.research_id).at(-1)!.text;
    expect(notice).toContain("Research resumed.");
    expect(notice).toContain("Task limits updated.");
    expect(notice).toContain("Your previous conversation ended with an error:");
    expect(notice).not.toContain("Your conversation is restarting.");
    expect(f.supervisor.service.research()).toMatchObject({
      status: "running",
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      worker_launches: 2,
      limits: { max_proposals: 3 },
    });
  },
);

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
  const prepare = vi.fn();
  const other = new Supervisor(f.store, f.s.research_id, { prepare });
  await expect(other.run()).rejects.toThrow("already owned");
  expect(prepare).not.toHaveBeenCalled();
  expect(f.store.getResearch(f.s.research_id).process_id).toBe(process.pid);
  f.supervisor.stop(200);
  f.supervisor.stop(200);
  await running;
  expect(close).toHaveBeenCalledTimes(1);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    process_id: null,
    process_start_identity: null,
    api_address: null,
  });
});

it("rolls back context preparation together with ownership when startup fails", async () => {
  const f = await fixture({
    prepare: (mutation) => {
      mutation.research.researcher_status = "starting";
      f.store.setSetting("prepared-context", { source: "old-session" });
      throw new Error("invalid saved context");
    },
  });
  const before = f.store.snapshot(f.s.research_id);
  await expect(f.supervisor.run()).rejects.toThrow("invalid saved context");
  expect(f.store.snapshot(f.s.research_id)).toEqual(before);
  expect(f.store.setting("prepared-context")).toBeUndefined();
  const { projectIdentity } = await import("../src/supervisor/project.js");
  expect(
    f.store.setting("project_owner:" + (await projectIdentity(f.root))),
  ).toBeUndefined();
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
        candidate_commit: f.s.baseline.commit,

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
  const address = f.store.getResearch(f.s.research_id).api_address!;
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
    process_id: null,
    process_start_identity: null,
    api_address: null,
  });
  const seq = f.store.getResearch(f.s.research_id).state_version;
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
  const address = f.store.getResearch(f.s.research_id).api_address!;
  vi.spyOn(f.store, "saveWorker").mockImplementation(() => {
    throw new Error("injected write failure");
  });
  f.supervisor.stop(0);
  await expect(running).rejects.toThrow("injected write failure");
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    process_id: null,
    api_address: null,
    last_error: {
      source: "supervisor",
      operation: "shutdown",
      occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      message: "injected write failure",
    },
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
  expect(f.store.getResearch(f.s.research_id).process_id).toBeNull();
  never.resolve();
});

it.each(["role", "guard"] as const)(
  "retains project ownership after a user-stop timeout until the %s settles",
  async (pending) => {
    const ready = deferred<void>();
    const release = deferred<void>();
    const f = await fixture({
      onReady: () => ready.resolve(),
      shellGuard: {
        close: () =>
          pending === "guard" ? release.promise : Promise.resolve(),
      } as unknown as ProcessGuard,
      runRole: () => release.promise,
    });
    f.internal.schedule = async () => {};
    const running = f.supervisor.run();
    cleanup.push(async () => {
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
    expect(current.process_id).toBe(process.pid);
    expect(
      f.store.setting<SupervisorRun>(
        supervisorRunKey(f.s.research_id, current.instance_id!),
      )?.state,
    ).toBe("running");
    await expect(
      new Supervisor(f.store, f.s.research_id).run(),
    ).rejects.toThrow("already owned");
    release.resolve();
    await running;
    expect(f.store.getResearch(f.s.research_id).process_id).toBeNull();
    expect(
      f.store.setting<SupervisorRun>(
        supervisorRunKey(f.s.research_id, current.instance_id!),
      )?.exit?.reason,
    ).toBe("user_stop");
  },
);

it("bounds a pending user stop when the host subsequently exits", async () => {
  const ready = deferred<void>();
  const release = deferred<void>();
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: () => release.promise } as unknown as ProcessGuard,
    runRole: () => release.promise,
  });
  f.internal.schedule = async () => {};
  const running = f.supervisor.run();
  cleanup.push(async () => {
    release.resolve();
    f.supervisor.stop(0, "normal_exit");
    await running.catch(() => {});
  });
  await ready.promise;
  await f.internal.launch("researcher");
  f.supervisor.stop(20, "user_stop");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const current = f.store.getResearch(f.s.research_id);
  const before = Date.now();
  f.supervisor.stop(20, "normal_exit");
  await running;
  expect(Date.now() - before).toBeLessThan(500);
  expect(f.store.getResearch(f.s.research_id).process_id).toBeNull();
  expect(
    f.store.setting<SupervisorRun>(
      supervisorRunKey(f.s.research_id, current.instance_id!),
    )?.exit?.reason,
  ).toBe("normal_exit");
  release.resolve();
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

it("detaches Supervisor ownership from Pi and supports authenticated stop and restart", async () => {
  const { startSupervisor } = await import("../src/supervisor/detached.js");
  const stop = async () => {
    const state = f.store.getResearch(f.s.research_id);
    const response = await fetch(state.api_address + "/api/commands", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + f.store.issueToken(f.s.research_id, "admin"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        command: "stop",
        request_id: "stop-" + state.instance_id,
      }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(
      () => expect(f.store.getResearch(f.s.research_id).process_id).toBeNull(),
      { timeout: 10000 },
    );
  };
  const f = await fixture();
  f.store.mutate(f.s.research_id, "prepare", (m) => {
    m.research.status = "paused";
    m.research.researcher_status = "failed";
    f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    return {};
  });
  cleanup.push(async () => {
    const pid = f.store.getResearch(f.s.research_id).process_id;
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  });
  // Simulate a frontend Pi that launches research and exits completely. The
  // detached child must outlive both that process and its startup IPC channel.
  const aliases = getHostModules().aliases;
  const launchScript = `
    import { createJiti } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("jiti")).href)};
    import { pathToFileURL } from "node:url";
    const aliases = ${JSON.stringify(aliases)};
    const modules = {};
    for (const [name, path] of Object.entries(aliases)) modules[name] = await import(pathToFileURL(path).href);
    const loader = createJiti(${JSON.stringify(pathToFileURL(resolve("dist/process/bootstrap.js")).href)}, { tryNative: false, moduleCache: false, virtualModules: modules, alias: aliases });
    const { setHostModules } = await loader.import(${JSON.stringify(pathToFileURL(resolve("dist/pi/host-modules.js")).href)});
    setHostModules({ modules, aliases });
    const { startSupervisor } = await loader.import(${JSON.stringify(pathToFileURL(resolve("dist/supervisor/detached.js")).href)});
    await startSupervisor(${JSON.stringify(f.store.path)}, ${JSON.stringify(f.s.research_id)});
  `;
  await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", launchScript],
    { timeout: 15_000 },
  );
  expect(f.store.getResearch(f.s.research_id).process_id).not.toBe(process.pid);
  expect(f.store.getResearch(f.s.research_id).process_id).toBeGreaterThan(0);
  await expect(
    startSupervisor(f.store.path, f.s.research_id),
  ).rejects.toThrow();
  const instance = f.store.getResearch(f.s.research_id).instance_id!;
  f.store.mutate(f.s.research_id, "review_started", (m) => {
    f.store.saveReview(m, {
      review_id: "stopped-review",
      run_boundary: 0,
      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: f.s.research_id,
      worker_id: f.w.worker_id,
      status: "running",
      candidate_commit: "a".repeat(40),

      feedback: "",
      session: null,
      created_at: Date.now(),
      finished_at: null,
      last_error: null,
    });
  });
  await stop();
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    last_error: { operation: "shutdown" },
    finished_at: expect.any(Number),
  });
  expect(f.store.getResearch(f.s.research_id).process_id).toBeNull();
  expect(
    f.store.setting<SupervisorRun>(supervisorRunKey(f.s.research_id, instance))
      ?.exit?.reason,
  ).toBe("user_stop");
  expect(f.store.workers(f.s.research_id)[0]?.status).toBe("interrupted");
  f.store.mutate(f.s.research_id, "retry_fixture", (m) => {
    m.research.researcher_status = "failed";
    return {};
  });
  await startSupervisor(f.store.path, f.s.research_id);
  expect(f.store.getResearch(f.s.research_id).process_id).not.toBe(process.pid);
  await stop();
});

it.each(["stop", "kill", "agent"] as const)(
  "drains a detached Supervisor's role, guard and command before recovery (%s)",
  async (ending) => {
    const { startSupervisor } = await import("../src/supervisor/detached.js");
    const { subagentsPackagePath } = await import(
      "./support/research-session.js"
    );
    const f = await fixture();
    const agentDir = join(f.root, "agent");
    const pidFile = join(f.root, "command.pid");
    const commandScript = join(f.root, "command.cjs");
    const plugin = join(f.root, "provider.ts");
    await writeFile(
      commandScript,
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    // POSIX quoting is also supported by Pi's configured Git Bash on Windows.
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    const command =
      quote(process.execPath.replaceAll("\\", "/")) +
      " " +
      quote(commandScript.replaceAll("\\", "/"));
    await writeFile(
      plugin,
      `
      import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
      export default function(pi) {
        const provider = fauxProvider({provider:'fixture', models:[{id:'test',contextWindow:32768,maxTokens:4096}], tokensPerSecond:Infinity});
        provider.setResponses([fauxAssistantMessage(fauxToolCall('bash', {command:${JSON.stringify(command)}}), {stopReason:'toolUse'})]);
        pi.registerProvider(provider.provider);
      }
    `,
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [subagentsPackagePath],
        extensions: [plugin],
      }),
    );
    f.store.mutate(f.s.research_id, "prepare_process_test", (m) => {
      m.research.config = mergeConfig({
        dashboard_port: 0,
        roles: { researcher: { model: "fixture/test", thinkingLevel: "off" } },
      });
      f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    });
    let owner: Research | undefined;
    let runtime: Runtime | undefined;
    let commandPid: number | undefined;
    try {
      await startSupervisor(f.store.path, f.s.research_id);
      owner = f.store.getResearch(f.s.research_id);
      await vi.waitFor(
        async () => {
          commandPid = Number(await readFile(pidFile, "utf8"));
          expect(commandPid).toBeGreaterThan(0);
          runtime = f.store.setting<Runtime>(
            "runtime:" + f.s.research_id + ":researcher",
          );
          expect(runtime?.guard_pid).toBeGreaterThan(0);
          expect(
            f.store.getResearch(f.s.research_id).researcher_session,
          ).not.toBeNull();
        },
        { timeout: 20_000, interval: 100 },
      );
      const commandStart = await processIdentity(commandPid!);
      if (ending === "agent") {
        process.kill(runtime!.pid!, "SIGKILL");
        await vi.waitFor(
          () =>
            expect(f.store.getResearch(f.s.research_id)).toMatchObject({
              researcher_status: "failed",
              last_error: { source: "researcher", operation: "run" },
            }),
          { timeout: 10_000 },
        );
        await vi.waitFor(
          () =>
            expect(
              f.store.setting<Runtime>(
                "runtime:" + f.s.research_id + ":researcher",
              )?.cleanup?.status,
            ).toBe("confirmed"),
          { timeout: 15_000 },
        );
        expect(await researchOwnerState(owner)).toBe("alive");
        expect(
          await researchOwnerState({
            process_id: commandPid!,
            process_start_identity: commandStart,
          }),
        ).toBe("stopped");
      }
      if (ending === "kill") process.kill(owner.process_id!, "SIGKILL");
      else {
        const response = await fetch(owner.api_address + "/api/commands", {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " + f.store.issueToken(f.s.research_id, "admin"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            command: "stop",
            request_id: "stop-with-command",
          }),
        });
        expect(response.status).toBe(200);
      }
      await vi.waitFor(
        async () => expect(await researchOwnerState(owner!)).toBe("stopped"),
        { timeout: 15_000 },
      );
      // The same recovery path is used by attach. It must not finish while
      // the disconnected role or its independent command guard is still alive.
      await reconcileStoppedResearch(f.store, f.s.research_id);
      for (const [pid, start] of [
        [runtime!.pid, runtime!.start],
        [runtime!.guard_pid, runtime!.guard_start],
        [commandPid, commandStart],
      ] as const)
        expect(
          await researchOwnerState({
            process_id: pid!,
            process_start_identity: start ?? null,
          }),
        ).toBe("stopped");
      expect(
        f.store.setting<Runtime>("runtime:" + f.s.research_id + ":researcher")
          ?.cleanup?.status,
      ).toBe("confirmed");
      expect(f.store.getResearch(f.s.research_id)).toMatchObject({
        process_id: null,
        api_address: null,
        researcher_status: "stopped",
      });
      expect(
        f.store.setting<SupervisorRun>(
          supervisorRunKey(f.s.research_id, owner.instance_id!),
        )?.exit?.reason,
      ).toBe(ending === "kill" ? "unclean_exit" : "user_stop");
      expect(f.store.pending(f.s.research_id, "supervisor")).toEqual([]);
      if (ending === "kill")
        expect(f.store.getResearch(f.s.research_id).last_error?.operation).toBe(
          "reconcile_interruption",
        );
      const version = f.store.getResearch(f.s.research_id).state_version;
      expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(
        false,
      );
      expect(f.store.getResearch(f.s.research_id).state_version).toBe(version);
    } finally {
      if (owner && (await researchOwnerState(owner)) !== "stopped") {
        try {
          process.kill(owner.process_id!, "SIGKILL");
        } catch {}
        await vi.waitFor(
          async () => expect(await researchOwnerState(owner!)).toBe("stopped"),
          { timeout: 10_000 },
        );
      }
      await reconcileStoppedResearch(f.store, f.s.research_id);
    }
  },
  60_000,
);

it("settles an old owner's queued experiments on recovery without replaying their commands", async () => {
  const ready = deferred<void>();
  const f = await fixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "begin_evaluation",
    {
      actor: {
        role: "worker",
        worker_id: f.w.worker_id,
        token: f.w.runner_token,
        nonce: "old-session",
      },
      worker_id: f.w.worker_id,
      command: "must-not-run",
    },
    "old-admission",
  );
  f.internal.schedule = async () => {};
  const begin = vi.spyOn(f.supervisor.service, "beginEvaluation");
  const running = f.supervisor.run();
  try {
    await ready.promise;
    expect(f.store.response("old-admission")).toMatchObject({
      error_code: "request_cancelled",
    });
    expect(f.store.response("old-admission")?.error).toContain(
      "previous Supervisor ended",
    );
    expect(begin).not.toHaveBeenCalled();
    expect(f.store.evaluations(f.s.research_id)).toEqual([]);
  } finally {
    f.supervisor.stop();
    await running;
  }
});

it("refresh freezes the final closed session after cleanup and preserves queued Worker messages", async () => {
  const drain = deferred<void>();
  const started: RunnerOptions[] = [];
  const f = await fixture({
    runRole: async (options) => {
      started.push(options);
      if (started.length === 1) await drain.promise;
      else
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
    },
  });
  await f.internal.launch("researcher");
  const first = started[0]!;
  const actor = {
    role: "researcher" as const,
    token: first.token,
    nonce: first.nonce,
  };
  const source = {
    file_path: "/native/researcher.jsonl",
    session_id: "old",
    leaf_id: "before-tool-result",
    branch_hash: "a".repeat(64),
  };
  f.store.mutate(f.s.research_id, "session", (m) => {
    m.research.researcher_session = source;
  });
  await mkdir(f.s.directory, { recursive: true });
  await f.supervisor.service.refresh("# Latest handoff", "refresh", actor);
  await f.internal.schedule();
  expect(started).toHaveLength(1);
  const finalSource = {
    ...source,
    leaf_id: "after-tool-result",
    branch_hash: "b".repeat(64),
  };
  f.store.mutate(f.s.research_id, "final_session_and_worker_result", (m) => {
    m.research.researcher_session = finalSource;
    f.store.saveMessage(m, {
      message_id: "queued-result",
      research_id: f.s.research_id,
      worker_id: f.w.worker_id,
      role: "researcher",
      kind: "result",
      text: "Worker finished during refresh",
      mode: "queue",
      created_at: Date.now(),
      acknowledged_at: null,
    });
  });
  drain.resolve();
  await vi.waitFor(async () =>
    expect(
      await f.internal.alive(
        f.store.setting<Runtime>("runtime:" + f.s.research_id + ":researcher")!,
      ),
    ).toBe(false),
  );
  await f.internal.schedule();
  expect(started).toHaveLength(2);
  expect(
    f.store.setting("researcher_context:" + f.s.research_id),
  ).toMatchObject({
    request_id: "refresh",
    kind: "refresh",
    source: finalSource,
  });
  expect(f.store.getResearch(f.s.research_id).researcher_session).toBeNull();
  expect(
    f.store.messages(f.s.research_id, true).map((m) => m.message_id),
  ).toContain("queued-result");
  expect(
    f.store.messages(f.s.research_id, true).some((m) => m.kind === "handoff"),
  ).toBe(false);
});

it("repairs a dead owner without launching roles, and explicit reload preserves the refresh count", async () => {
  const runRole = vi.fn(async () => {});
  const f = await fixture({ runRole });
  const source = {
    file_path: "/saved/researcher.jsonl",
    session_id: "previous",
    leaf_id: "leaf",
    branch_hash: "a".repeat(64),
  };
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.instance_id = "dead-owner";
    m.research.process_id = 999999999;
    m.research.process_start_identity = "gone";
    m.research.researcher_session = source;
    m.research.researcher_refresh_count = 4;
    f.store.saveWorker(m, { ...f.w, status: "running" });
  });
  f.store.setSetting(supervisorRunKey(f.s.research_id, "dead-owner"), {
    instance_id: "dead-owner",
    state: "running",
    started_at: "2026-01-01T00:00:00Z",
  } satisfies SupervisorRun);
  const command = f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "launch",
    {},
    "stale-command",
  );
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(true);
  expect(runRole).not.toHaveBeenCalled();
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "interrupted",
    last_error: { operation: "reconcile_interruption" },
  });
  expect(f.store.response(command)?.error_code).toBe("request_cancelled");
  const repaired = f.store.getResearch(f.s.research_id);
  expect(repaired).toMatchObject({
    researcher_status: "stopped",
    researcher_refresh_count: 4,
    researcher_session: source,
    process_id: null,
  });
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.getResearch(f.s.research_id).state_version).toBe(
    repaired.state_version,
  );
  prepareResearchReload(f.store, f.s.research_id);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    researcher_status: "starting",
    researcher_session: null,
    researcher_refresh_count: 4,
  });
  const context = f.store.setting<ResearcherContext>(
    researcherContextKey(f.s.research_id),
  )!;
  expect(context).toMatchObject({ kind: "reload", source });
  expect(context.notice).toContain("unclean_exit");
  expect(context.notice).toContain(f.w.worker_id);
  expect(runRole).not.toHaveBeenCalled();
});

it("never reconciles an owner whose process identity is still alive", async () => {
  const f = await fixture();
  const identity = await processIdentity(process.pid);
  f.store.mutate(f.s.research_id, "live_owner", (m) => {
    m.research.instance_id = "alive";
    m.research.process_id = process.pid;
    m.research.process_start_identity = identity;
  });
  const before = f.store.snapshot(f.s.research_id);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.snapshot(f.s.research_id)).toEqual(before);
});

it.each(["closed", "replaced"] as const)(
  "abandons delayed shutdown bookkeeping when its instance was %s",
  async (transition) => {
    const f = await fixture();
    f.store.mutate(f.s.research_id, "old_owner", (m) => {
      m.research.instance_id = "old";
    });
    const inspecting = deferred<void>();
    const release = deferred<void>();
    vi.spyOn(
      ResearchService.prototype,
      "reconcileExecutions",
    ).mockImplementationOnce(async () => {
      inspecting.resolve();
      await release.promise;
      return [];
    });
    const delayed = finishResearchRun(
      f.store,
      f.s.research_id,
      "old",
      "unclean_exit",
    );
    await inspecting.promise;
    if (transition === "closed") {
      await finishResearchRun(f.store, f.s.research_id, "old", "unclean_exit");
      prepareResearchReload(f.store, f.s.research_id);
    } else
      f.store.mutate(f.s.research_id, "replacement_owner", (m) => {
        m.research.instance_id = "replacement";
        m.research.researcher_status = "starting";
      });
    const request = f.store.enqueue(
      f.s.research_id,
      "supervisor",
      "session",
      {},
      "new-session-request",
    );
    const before = f.store.snapshot(f.s.research_id);
    release.resolve();
    await delayed;
    expect(f.store.snapshot(f.s.research_id)).toEqual(before);
    expect(f.store.response(request)).toMatchObject({
      finished_at: null,
      error: null,
    });
  },
);

it("retries partially saved interruption records and writes the closed marker last", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.instance_id = "partial";
    m.research.process_id = 999999999;
    m.research.process_start_identity = "gone";
    f.store.saveWorker(m, { ...f.w, status: "running" });
  });
  f.store.mutate(f.s.research_id, "second_worker", (m) =>
    f.store.saveWorker(m, { ...worker(f.s, "second"), status: "reviewing" }),
  );
  f.store.mutate(f.s.research_id, "review_started", (m) => {
    f.store.saveReview(m, {
      review_id: "partial-review",
      run_boundary: 0,
      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: f.s.research_id,
      worker_id: "second",
      status: "running",
      candidate_commit: "a".repeat(40),

      feedback: "",
      session: null,
      created_at: Date.now(),
      finished_at: null,
      last_error: null,
    });
  });
  const save = f.store.saveWorker.bind(f.store);
  const injected = vi
    .spyOn(f.store, "saveWorker")
    .mockImplementation((m, w) => {
      if (w.worker_id === "second") throw new Error("interrupted again");
      return save(m, w);
    });
  await expect(
    reconcileStoppedResearch(f.store, f.s.research_id),
  ).rejects.toThrow("interrupted again");
  expect(
    f.store.setting<SupervisorRun>(supervisorRunKey(f.s.research_id, "partial"))
      ?.state,
  ).not.toBe("closed");
  const review = f.store.reviews(f.s.research_id)[0];
  expect(review).toMatchObject({
    status: "interrupted",
    last_error: { operation: "reconcile_interruption" },
    finished_at: expect.any(Number),
  });
  const first = f.store.worker(f.s.research_id, f.w.worker_id);
  injected.mockRestore();
  await reconcileStoppedResearch(f.store, f.s.research_id);
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(first);
  expect(f.store.reviews(f.s.research_id)[0]).toEqual(review);
  expect(f.store.worker(f.s.research_id, "second").status).toBe("interrupted");
  expect(
    f.store.setting<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "partial"),
    ),
  ).toMatchObject({ state: "closed", exit: { reason: "unclean_exit" } });
});

it("preserves normal shutdown information on subsequent reconciliation and reload", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "owner", (m) => {
    m.research.instance_id = "normal";
  });
  await finishResearchRun(f.store, f.s.research_id, "normal", "normal_exit");
  const state = f.store.getResearch(f.s.research_id);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.getResearch(f.s.research_id)).toEqual(state);
  prepareResearchReload(f.store, f.s.research_id);
  const context = f.store.setting<ResearcherContext>(
    researcherContextKey(f.s.research_id),
  )!;
  expect(context.notice).toContain("normal_exit");
  expect(context.notice).not.toContain(
    "disappeared without completing shutdown",
  );
});

it.each(["refresh", "reload", "retry"] as const)(
  "counts only successfully registered refresh contexts (%s)",
  async (kind) => {
    const started = deferred<RunnerOptions>();
    const f = await fixture({
      runRole: async (options) => {
        started.resolve(options);
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      },
    });
    f.store.setSetting(researcherContextKey(f.s.research_id), {
      request_id: "transition",
      kind,
      source: null,
    } satisfies ResearcherContext);
    await f.internal.launch("researcher");
    const options = await started.promise;
    expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(
      0,
    );
    const args = {
      actor: { role: "researcher", token: options.token, nonce: options.nonce },
      pid: process.pid,
      process_start: await processIdentity(process.pid),
      session_id: "new-session",
      context_request_id: "transition",
    };
    await f.internal.dispatch("ready", "register", args);
    await f.internal.dispatch("ready-again", "register", args);
    expect(
      f.store.db
        .prepare("SELECT key FROM settings WHERE key GLOB 'model:*'")
        .all(),
    ).toEqual([]);
    expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(
      kind === "refresh" ? 1 : 0,
    );
    f.supervisor.stop();
  },
);

it("retains the source and interruption notice when rebuilding a failed context is retried", async () => {
  const f = await fixture();
  const source = {
    file_path: "/old/session.jsonl",
    session_id: "old",
    leaf_id: "leaf",
    branch_hash: "a".repeat(64),
  };
  f.store.setSetting(researcherContextKey(f.s.research_id), {
    request_id: "reload",
    kind: "reload",
    source,
    notice: "Previous Pi was interrupted",
  } satisfies ResearcherContext);
  f.store.mutate(f.s.research_id, "summary_failed", (m) => {
    m.research.researcher_status = "failed";
    m.research.researcher_session = null;
  });
  f.supervisor.service.resume("retry-summary");
  expect(f.store.setting(researcherContextKey(f.s.research_id))).toMatchObject({
    kind: "retry",
    source,
    notice: "Previous Pi was interrupted",
  });
  expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(0);
});

it("preserves live external request owners while releasing dead owners during reconciliation", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.instance_id = "dead-host";
    m.research.process_id = 999999999;
    m.research.process_start_identity = "gone";
  });
  f.store.orm
    .insert(requests)
    .values([
      {
        id: "live-helper",
        research_id: f.s.research_id,
        owner_pid: process.pid,
        owner_start: (await processIdentity(process.pid))!,
        source: "helper",
        state: "active",
        created_at: 1,
      },
      {
        id: "dead-host",
        research_id: f.s.research_id,
        owner_pid: 999999999,
        owner_start: "gone",
        source: "researcher",
        state: "active",
        created_at: 1,
      },
    ])
    .run();
  await reconcileStoppedResearch(f.store, f.s.research_id);
  const rows = f.store.orm.select().from(requests).all();
  expect(rows.find((r) => r.id === "live-helper")?.state).toBe("active");
  expect(rows.find((r) => r.id === "dead-host")?.state).toBe("cancelled");
});

it("claims one research per Git project atomically, including linked worktrees", async () => {
  const { projectClaim, projectIdentity } = await import(
    "../src/supervisor/project.js"
  );
  const { root, store, s } = await fixture();
  await git(root, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  const linked = join(root, "linked");
  await git(root, ["worktree", "add", "--detach", linked]);
  expect(await projectIdentity(linked)).toBe(await projectIdentity(root));
  const other = research(linked, "mnopqrstuvwx");
  store.createResearch(other);
  const first = await projectClaim(store, s.research_id);
  const second = await projectClaim(store, other.research_id);
  const identity = await processIdentity(process.pid);
  store.mutate(s.research_id, "claim", (m) => {
    first();
    m.research.process_id = process.pid;
    m.research.process_start_identity = identity;
    return {};
  });
  expect(() =>
    store.mutate(other.research_id, "claim", () => {
      second();
      return {};
    }),
  ).toThrow("Another research is starting");
  await expect(projectClaim(store, other.research_id)).rejects.toThrow(
    "already has a running research",
  );
  store.mutate(s.research_id, "stop", (m) => {
    m.research.process_id = null;
    m.research.process_start_identity = null;
    return {};
  });
  const afterStop = await projectClaim(store, other.research_id);
  // The former owner can restart while the challenger is awaiting startup.
  store.mutate(s.research_id, "restart", (m) => {
    m.research.process_id = process.pid;
    m.research.process_start_identity = identity;
    return {};
  });
  expect(() =>
    store.mutate(other.research_id, "claim", () => {
      afterStop();
      return {};
    }),
  ).toThrow("Another research is starting");
  store.mutate(s.research_id, "stop", (m) => {
    m.research.process_id = null;
    m.research.process_start_identity = null;
    return {};
  });
  const freshClaim = await projectClaim(store, other.research_id);
  store.mutate(other.research_id, "claim", () => {
    freshClaim();
    return {};
  });
});

it("checks and reconciles only the selected Git project, retaining abnormal-exit warnings", async () => {
  const { checkProject } = await import("../src/client.js");
  const { root, store, s } = await fixture();
  const unrelated = await fixture();
  const other = research(unrelated.root, "mnopqrstuvwx");
  other.instance_id = "other-old";
  other.process_id = 2147483647;
  store.createResearch(other);
  store.mutate(s.research_id, "old_owner", (m) => {
    m.research.instance_id = "old";
    m.research.process_id = 2147483647;
    return {};
  });
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    const checked = await checkProject(root);
    expect(
      checked.map((r) => [r.research.research_id, r.owner, r.unclean]),
    ).toEqual([[s.research_id, "stopped", true]]);
    expect(store.getResearch(s.research_id).process_id).toBeNull();
    expect(store.getResearch(other.research_id).process_id).toBe(2147483647);
    expect((await checkProject(root))[0]!.unclean).toBe(true);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

it("records a Worker crash once and aborts only its pending Reviewer", async () => {
  let crash!: (error: Error) => void;
  const roles: RunnerOptions[] = [];
  const f = await fixture({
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
  await new Promise((resolve) => setTimeout(resolve, 10));
});

it("reserves terminal Worker capacity until both Worker and Reviewer cleanup are confirmed", async () => {
  const f = await fixture();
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
    "../src/supervisor/lifecycle.js"
  );
  const { writeGuardReport, roleGuardReport } = await import(
    "../src/resources/guard-report.js"
  );
  const f = await fixture();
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
  const f = await fixture({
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

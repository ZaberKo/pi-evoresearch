import { onTestFinished, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "../../src/git.js";
import { spawn } from "node:child_process";
import type { GuardedChild } from "../../src/resources/process-guard.js";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import {
  Supervisor,
  type Runtime,
  type SupervisorOptions,
} from "../../src/supervisor/main.js";
import { baselineFixture } from "./baseline.js";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
export function researchFixture(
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
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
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
export function workerFixture(s: Research, workerId = "mnopqrstuvwx"): Worker {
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
  };
}

export async function supervisorFixture(options: SupervisorOptions = {}) {
  // Lifecycle tests inject a controlled close promise. Give that test double
  // an actual command transport too, so startup Git follows the production API.
  if (options.shellGuard && !options.shellGuard.spawn)
    options.shellGuard.spawn = (command, args, spawnOptions) =>
      spawn(command, args, {
        ...spawnOptions,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: spawnOptions?.stdio
          ? [...spawnOptions.stdio]
          : ["ignore", "pipe", "pipe"],
      }) as unknown as GuardedChild;
  const root = await mkdtemp(join(tmpdir(), "evo-supervisor-"));
  const cleanups: (() => Promise<void> | void)[] = [
    () => rm(root, { recursive: true, force: true }),
  ];
  const onCleanup = (action: () => Promise<void> | void) =>
    cleanups.push(action);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    const errors: unknown[] = [];
    for (const action of cleanups.reverse()) {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "Supervisor fixture cleanup failed");
  });
  await git(root, ["init", "--quiet"]);
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  onCleanup(() => store.close());
  const s = researchFixture(root);
  store.createResearch(s);
  const w = workerFixture(s);
  store.mutate(s.research_id, "worker_fixture", (m) => store.saveWorker(m, w));
  const supervisor = new Supervisor(store, s.research_id, options);
  // Await the actual lifecycle tasks so their final SQLite writes finish before
  // closing the fixture, including injected runners launched without run().
  const roles = (
    supervisor as unknown as {
      roles: Map<string, { promise: Promise<void> }>;
    }
  ).roles;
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
  const runs = new Set<Promise<void>>();
  const run = () => {
    const pending = supervisor.run();
    runs.add(pending);
    void pending.finally(() => runs.delete(pending)).catch(() => {});
    return pending;
  };
  onCleanup(async () => {
    supervisor.stop(0, "normal_exit");
    await Promise.allSettled([
      ...runs,
      ...[...roles.values()].map((role) => role.promise),
    ]);
  });
  return { root, store, s, w, supervisor, internal, run, onCleanup };
}

import { researchFixture, workerFixture } from "./research.js";
import { onTestFinished, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../src/git.js";
import { spawn } from "node:child_process";
import type { GuardedChild } from "../../src/resources/process-guard.js";
import { Store } from "../../src/store/index.js";
import type { Worker } from "../../src/protocol/index.js";
import {
  Supervisor,
  type SupervisorOptions,
} from "../../src/supervisor/main.js";
import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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
  const root = await realpath(await mkdtemp(join(tmpdir(), "evo-supervisor-")));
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
  await mkdir(s.directory, { recursive: true });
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
    hasRoleTask(runtime: RoleRuntime): boolean;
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

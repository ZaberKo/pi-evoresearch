import { runtimeFixture } from "../support/runtime.js";
import { writeRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runOutputRef } from "../../src/evaluation/run-archive.js";
import { createWorktree } from "../../src/git.js";
import type { Worker } from "../../src/protocol/index.js";
import { readArtifact } from "../../src/server/artifacts.js";
import { Queries } from "../../src/store/queries.js";
import { WorktreeGc } from "../../src/supervisor/worktree-gc.js";
import { researchTask } from "../../src/task/index.js";
import { git } from "../support/git.js";
import { workerFixture } from "../support/research.js";
import {
  measuredRun,
  passReview,
  useServiceFixture,
} from "../support/service.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { patchWorker } from "../support/worker-state.js";

const { serviceFixture } = useServiceFixture();
const drained = () => false;

async function setup(keep: number) {
  const f = await serviceFixture();
  f.s.config.effective.worktree_gc.keep_last = keep;
  const add = async (id: string, finished_at: number) => {
    const w = workerFixture(f.s, id);
    await createWorktree(researchTask(f.s), w);
    f.db.mutate(f.s.research_id, "worker_fixture", (m) =>
      f.db.saveWorker(m, { ...w, status: "cancelled", finished_at }),
    );
    return w;
  };
  const close = (status: Worker["status"] = "failed") =>
    patchWorker(f.service, f.w.worker_id, { status, finished_at: 10 });
  return { ...f, add, close, start: () => new WorktreeGc(f.db, f.s) };
}

it("retains the newest eligible checkout by finish time, including out-of-order exits", async () => {
  const f = await setup(1);
  f.close("interrupted");
  await writeFile(join(f.w.worktree_path, "src/ignored.js"), "cache");
  const old = await f.add("old", 5);
  const dirty = await f.add("dirty", 20);
  await writeFile(join(dirty.worktree_path, "scratch"), "untracked");
  const gc = f.start();
  await gc.collect(drained);
  expect(existsSync(old.worktree_path)).toBe(false);
  expect(existsSync(f.w.worktree_path)).toBe(true);
  const next = await f.add("next", 30);
  gc.enqueue(next.worker_id);
  await gc.collect(drained);
  expect(existsSync(f.w.worktree_path)).toBe(false);
  expect(existsSync(next.worktree_path)).toBe(true);
  expect(existsSync(dirty.worktree_path)).toBe(true);
  expect(git(f.repo, "rev-parse", f.w.branch)).toHaveLength(40);
  expect(git(f.repo, "worktree", "list", "--porcelain")).not.toContain(
    f.w.worktree_path,
  );
});

it("rechecks an older checkout before eviction and protects staged changes", async () => {
  const f = await setup(1);
  f.close();
  const gc = f.start();
  await gc.collect(drained);
  await writeFile(join(f.w.worktree_path, "src/model.js"), "edit");
  git(f.w.worktree_path, "add", ".");
  const next = await f.add("next", 30);
  gc.enqueue(next.worker_id);
  await gc.collect(drained);
  expect(git(f.w.worktree_path, "show", ":src/model.js")).toBe("edit");
  expect(existsSync(next.worktree_path)).toBe(true);
});

it("keeps a checkout while an experiment's process status is unknown", async () => {
  const f = await setup(0);
  await passReview(f, "review");
  const { result: run } = await f.service.beginEvaluation(
    f.w.worker_id,
    "evaluate",
    "run",
  );
  f.db.mutate(f.s.research_id, "interrupted_run", (m) =>
    f.db.saveEvaluation(m, { ...run, status: "unknown" }),
  );
  f.close("interrupted");
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  await f.start().collect(drained);
  expect(existsSync(f.w.worktree_path)).toBe(true);
});

it("preserves ignored evidence and manually committed files without an output commit", async () => {
  const f = await setup(0);
  await passReview(f, "review");
  const run = (
    await f.service.beginEvaluation(f.w.worker_id, "evaluate", "run")
  ).result;
  await mkdir(run.output_directory, { recursive: true });
  await writeFile(run.log_path, "only copy");
  f.db.mutate(f.s.research_id, "failed_run", (m) =>
    f.db.saveEvaluation(m, {
      ...run,
      status: "failed",
      archive_error: "archive failed",
    }),
  );
  git(f.w.worktree_path, "add", ".");
  git(f.w.worktree_path, "commit", "-qm", "manual output");
  f.close();
  const ignored = await f.add("ignored", 40);
  await mkdir(join(ignored.experiment_path, "src"), { recursive: true });
  await writeFile(join(ignored.experiment_path, "src/ignored.js"), "evidence");
  await writeFile(join(ignored.experiment_path, ".gitignore"), "*");
  expect(git(ignored.worktree_path, "status", "--porcelain")).toBe("");
  await f.start().collect(drained);
  expect(existsSync(run.log_path)).toBe(true);
  expect(existsSync(ignored.worktree_path)).toBe(true);
});

it("waits for all writers, keeps branches and run refs, and serves history after cleanup", async () => {
  const f = await setup(0);
  const queries = new Queries(f.db, f.s.research_id);
  expect(await queries.get(f.w.worker_id)).toMatchObject({
    worktree: f.w.worktree_path,
    experiment: f.w.experiment_path,
    assignment: f.w.assignment.file_path,
  });
  await passReview(f, "review");
  await measuredRun(f, "run", 0.01);
  const session = {
    file_path: "/native/session.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await f.service.complete(
    f.w.worker_id,
    "Test report",
    session,
    "record",
    "completed",
  );
  const gc = f.start();
  gc.enqueue(f.w.worker_id);
  await gc.collect(drained);
  expect(existsSync(f.w.worktree_path)).toBe(true);
  f.service.closeWorker(f.w.worker_id, session, "close");
  const key = [f.s.research_id, "review:review"] as const;
  const reviewer = {
    ...runtimeFixture("reviewer"),
    request_id: "review",
    worker_id: f.w.worker_id,
    nonce: "review",
    done: true,
  };
  writeRoleRuntime(f.db, ...key, {
    ...reviewer,
    cleanup: { status: "unconfirmed" },
  });
  gc.enqueue(f.w.worker_id);
  await gc.collect(drained);
  expect(existsSync(f.w.worktree_path)).toBe(true);
  writeRoleRuntime(f.db, ...key, {
    ...reviewer,
    cleanup: { status: "confirmed" },
  });
  await gc.collect((runtime) => runtime.nonce === "review");
  expect(existsSync(f.w.worktree_path)).toBe(true);
  await gc.collect(drained);
  expect(existsSync(f.w.worktree_path)).toBe(false);
  const detail = await queries.get(f.w.worker_id);
  expect(detail).toMatchObject({
    worktree: null,
    experiment: null,
    current_commit: null,
  });
  expect(git(f.repo, "show", detail.report!)).toBe("Test report");
  expect(git(f.repo, "show", detail.assignment!)).toBe(f.assignment);
  expect(
    queries.frontier().items.find((item) => item.worker_id === f.w.worker_id)
      ?.report_path,
  ).toBe(detail.report);
  const [run] = f.db.evaluations(f.s.research_id, f.w.worker_id);
  expect(git(f.repo, "rev-parse", runOutputRef(run!))).toBe(run!.output_commit);
  const artifact = (kind: string) =>
    readArtifact(f.db, f.s.research_id, {
      workerId: f.w.worker_id,
      evaluationId: null,
      kind,
    });
  expect(await artifact("report")).toContain("Test report");
  expect(await artifact("log")).toBe("finished\n");
  expect(JSON.parse(await artifact("result"))).toEqual(detail.result);
  const child = workerFixture(f.s, "child");
  child.parent_commit = detail.final_commit!;
  await createWorktree(researchTask(f.s), child);
  expect(git(child.worktree_path, "rev-parse", "HEAD")).toBe(
    detail.final_commit,
  );
});

it("never counts or removes inherited checkouts in a fork", async () => {
  const f = await setup(0);
  f.close();
  f.db.mutate(f.s.research_id, "stop", (m) => {
    m.research.status = "stopped";
  });
  const fork = {
    ...f.s,
    research_id: "zzzzzzzzzzzz",
    directory: join(f.repo, ".evoresearch", "zzzzzzzzzzzz"),
  };
  f.db.createResearch(fork, { parentResearchId: f.s.research_id });
  const w = workerFixture(fork, "local");
  await createWorktree(researchTask(fork), w);
  f.db.mutate(fork.research_id, "worker_fixture", (m) =>
    f.db.saveWorker(m, { ...w, status: "failed" }),
  );
  await new WorktreeGc(f.db, fork).collect(drained);
  expect(existsSync(w.worktree_path)).toBe(false);
  expect(existsSync(f.w.worktree_path)).toBe(true);
});

function prepareCheckout(f: Awaited<ReturnType<typeof supervisorFixture>>) {
  git(
    f.root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "baseline",
  );
  git(f.root, "worktree", "add", "-q", "-b", f.w.branch, f.w.worktree_path);
}

it.each([true, false])(
  "applies enabled=%s at shutdown after the Worker has drained",
  async (enabled) => {
    const ready = deferred<void>();
    const f = await supervisorFixture({
      runRole: async (options) => {
        if (options.role === "worker") ready.resolve();
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      },
    });
    prepareCheckout(f);
    f.store.mutate(f.s.research_id, "settings", (m) => {
      m.research.config.effective.worktree_gc = { enabled, keep_last: 0 };
    });
    patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
    await f.internal.launch("worker", f.w.worker_id);
    const running = f.run();
    await ready.promise;
    await vi.waitFor(() =>
      expect(f.supervisor.service.research().supervisor_url).toBeTruthy(),
    );
    f.supervisor.stop(5000, "user_stop");
    await running;
    expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "interrupted",
    );
    expect(existsSync(f.w.worktree_path)).toBe(!enabled);
  },
);

it("releases the checkout during research only after the failed Worker exits", async () => {
  const failed = deferred<void>();
  const release = deferred<void>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      if (options.role === "worker") {
        f.supervisor.service.workerProblem(
          f.w.worker_id,
          "test",
          "failed",
          "worker",
          "run",
        );
        failed.resolve();
        await release.promise;
      } else {
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      }
    },
  });
  prepareCheckout(f);
  f.store.mutate(f.s.research_id, "settings", (m) => {
    m.research.config.effective.worktree_gc.keep_last = 0;
  });
  // Use the real scheduling loop with an already prepared, clean checkout.
  patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
  await f.internal.launch("worker", f.w.worker_id);
  const running = f.run();
  try {
    await failed.promise;
    await vi.waitFor(() =>
      expect(f.supervisor.service.research().supervisor_url).toBeTruthy(),
    );
    expect(existsSync(f.w.worktree_path)).toBe(true);
    release.resolve();
    await vi.waitFor(() => expect(existsSync(f.w.worktree_path)).toBe(false), {
      timeout: 5000,
    });
    expect(f.supervisor.service.research().status).toBe("running");
  } finally {
    release.resolve();
    f.supervisor.stop();
    await running;
  }
});

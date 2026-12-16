import {
  readRoleRuntime,
  writeRoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchTask } from "../../src/task/index.js";
import { it, expect, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createWorktree } from "../../src/git.js";

import { Supervisor } from "../../src/supervisor/main.js";

import { git } from "../support/git.js";
import {
  useServiceFixture,
  passReview,
  bindWorker,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();

async function queueFixture() {
  const f = await serviceFixture();
  await passReview(f);
  const supervisor = new Supervisor(f.db, f.s.research_id);
  const first = { worker: f.w, actor: await bindWorker(f) };
  const accepted = await f.service.launch(
    null,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "queue-worker",
    f.actor,
  );
  const w = f.db.worker(f.s.research_id, accepted.result.worker_id);
  await createWorktree(researchTask(f.s), w);
  await mkdir(join(w.worktree_path, experimentRelativePath(w)));
  await writeFile(
    join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
    w.assignment.content,
  );
  git(w.worktree_path, "add", ".");
  git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
  patchWorker(f.service, w.worker_id, { status: "running" });
  const secondFixture = { ...f, w };
  await passReview(secondFixture, "queue-review");
  const second = { worker: w, actor: await bindWorker(secondFixture) };
  f.db.mutate(f.s.research_id, "queue-limit", (m) => {
    m.research.limits.max_parallel_evaluations = 1;
  });
  const queue = supervisor.operations;
  const pump = () => queue.pump();
  const errors = new Map<string, Error & { code?: string }>();
  const enqueue = (who: typeof first, requestId: string) => {
    void queue
      .submit(requestId, "begin_evaluation", {
        actor: who.actor,
        worker_id: who.worker.worker_id,
        command: "node src/model.js",
      })
      .catch((error) => errors.set(requestId, error));
  };
  const until = async (check: () => void) =>
    vi.waitFor(() => {
      pump();
      check();
    });
  const idle = () => vi.waitFor(() => expect(queue.size).toBe(0));
  return {
    ...f,
    supervisor,
    first,
    second,
    pump,
    enqueue,
    until,
    idle,
    queue,
    errors,
  };
}

it("inherits Worker capacity for queued experiments and honors an explicit evaluation limit", async () => {
  const f = await queueFixture();
  f.db.mutate(f.s.research_id, "inherit-evaluation-limit", (m) => {
    m.research.limits.max_concurrent_workers = 1;
    m.research.limits.max_parallel_evaluations = null;
  });
  await f.service.beginEvaluation(
    f.first.worker.worker_id,
    "node src/model.js",
    "inherit-first",
  );
  expect(f.service.hasEvaluationCapacity()).toBe(false);
  f.enqueue(f.second, "inherit-second");
  f.pump();
  await f.idle();
  expect(f.queue.get("inherit-second")).not.toBeUndefined();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);

  f.db.mutate(f.s.research_id, "explicit-evaluation-limit", (m) => {
    m.research.limits.max_parallel_evaluations = 2;
  });
  expect(f.service.hasEvaluationCapacity()).toBe(true);
  await f.until(() => expect(f.queue.get("inherit-second")).toBeUndefined());
  await f.idle();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
});

it("admits FIFO by arrival order, keeps waiting in one request, and releases after failure", async () => {
  const f = await queueFixture();
  f.enqueue(f.first, "z-first");
  f.enqueue(f.second, "a-second");
  expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([
    f.first.worker.worker_id,
    f.second.worker.worker_id,
  ]);
  expect(
    f.db.snapshot(f.s.research_id, f.service.research().state_version)
      .evaluation_queue,
  ).toBeUndefined();
  await f.until(() => expect(f.queue.get("z-first")).toBeUndefined());
  await f.idle();
  const first = f.db.evaluations(f.s.research_id)[0]!;
  expect(first.worker_id).toBe(f.first.worker.worker_id);
  for (let i = 0; i < 3; i++) {
    f.pump();
    await f.idle();
  }
  expect(f.queue.get("a-second")).not.toBeUndefined();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
  expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([
    f.second.worker.worker_id,
  ]);
  await f.supervisor.service.finishEvaluation(
    first.evaluation_id,
    null,
    "failed before start",
    "finish-first",
    { never_started: true },
  );
  // Pausing dispatch must not pause already accepted Workers' experiments.
  f.db.mutate(f.s.research_id, "pause", (m) => {
    m.research.status = "paused";
  });
  await f.until(() => expect(f.queue.get("a-second")).toBeUndefined());
  await f.idle();
  expect(
    f.db
      .evaluations(f.s.research_id)
      .filter((e) => e.status === "starting")
      .map((e) => e.worker_id),
  ).toEqual([f.second.worker.worker_id]);
});

it("processes cancellation while capacity is full, including unresolved processes", async () => {
  const f = await queueFixture();
  const e = (
    await f.service.beginEvaluation(
      f.first.worker.worker_id,
      "node src/model.js",
      "occupied",
    )
  ).result;
  f.db.mutate(f.s.research_id, "unknown", (m) =>
    f.db.saveEvaluation(m, { ...e, status: "unknown" }),
  );
  f.enqueue(f.second, "waiting");
  f.pump();
  await f.idle();
  expect(f.queue.get("waiting")).not.toBeUndefined();
  await f.queue.submit("cancel-waiting", "cancel_evaluation_request", {
    actor: f.second.actor,
    worker_id: f.second.worker.worker_id,
    begin_request_id: "waiting",
  });
  await f.until(() =>
    expect(f.errors.get("waiting")?.code).toBe("request_cancelled"),
  );
  await f.idle();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
  expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([]);
});

it("admits queued experiments only after a terminal Worker's descendant cleanup is confirmed", async () => {
  const f = await queueFixture();
  const execution = (
    await f.service.beginEvaluation(
      f.first.worker.worker_id,
      "node src/model.js",
      "interrupted-first",
    )
  ).result;
  patchWorker(f.service, f.first.worker.worker_id, { status: "interrupted" });
  f.db.mutate(f.s.research_id, "unknown_outcome", (m) =>
    f.db.saveEvaluation(m, { ...execution, status: "unknown" }),
  );
  const key = [f.s.research_id, f.first.worker.worker_id] as const;
  const runtime = readRoleRuntime(f.db, ...key)!;
  for (const status of ["pending", "unconfirmed"] as const) {
    writeRoleRuntime(f.db, ...key, { ...runtime, cleanup: { status } });
    expect(f.service.hasEvaluationCapacity()).toBe(false);
    await expect(
      f.service.beginEvaluation(
        f.second.worker.worker_id,
        "node src/model.js",
        "blocked-" + status,
      ),
    ).rejects.toMatchObject({ code: "capacity_full" });
  }
  f.enqueue(f.second, "after-cleanup");
  f.pump();
  await f.idle();
  expect(f.queue.get("after-cleanup")).not.toBeUndefined();
  writeRoleRuntime(f.db, ...key, {
    ...runtime,
    cleanup: { status: "confirmed" },
  });
  expect(f.service.hasEvaluationCapacity()).toBe(true);
  await f.until(() => expect(f.queue.get("after-cleanup")).toBeUndefined());
  await f.idle();
  expect(f.errors.get("after-cleanup")).toBeUndefined();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
  expect(f.db.evaluation(f.s.research_id, execution.evaluation_id).status).toBe(
    "unknown",
  );
});

it("keeps the owning Worker reserved while a Reviewer is still cleaning up", async () => {
  const f = await queueFixture();
  const id = f.first.worker.worker_id;
  const review = f.db.reviews(f.s.research_id, id)[0]!;
  patchWorker(f.service, id, { status: "interrupted" });
  const runtime = readRoleRuntime(f.db, f.s.research_id, id)!;
  for (const status of ["pending", "unconfirmed", "confirmed"] as const) {
    writeRoleRuntime(f.db, f.s.research_id, "review:" + review.review_id, {
      ...runtime,
      role: "reviewer",
      request_id: review.review_id,
      cleanup: { status },
    });
    expect(f.service.reservedWorkerIds().has(id)).toBe(status !== "confirmed");
  }
});

it("rejects uncommitted code on admission without blocking the next request", async () => {
  const f = await queueFixture();
  const e = (
    await f.service.beginEvaluation(
      f.first.worker.worker_id,
      "node src/model.js",
      "occupied",
    )
  ).result;
  f.enqueue(f.second, "bad-head");
  f.enqueue(f.first, "next");
  f.pump();
  await f.idle();
  await writeFile(
    join(f.second.worker.worktree_path, "src/model.js"),
    'console.log("changed");\n',
  );
  await f.supervisor.service.finishEvaluation(
    e.evaluation_id,
    null,
    "cancel",
    "release",
    { never_started: true },
  );
  await f.until(() =>
    expect(f.errors.get("bad-head")?.message).toMatch(/commit|clean/i),
  );
  await f.until(() => expect(f.queue.get("next")).toBeUndefined());
  await f.idle();
  expect(
    f.db
      .evaluations(f.s.research_id)
      .filter((run) => run.worker_id === f.second.worker.worker_id),
  ).toEqual([]);
});

it("keeps waiting if the concurrency limit is lowered during validation", async () => {
  const f = await queueFixture();
  await f.service.beginEvaluation(
    f.first.worker.worker_id,
    "node src/model.js",
    "occupied",
  );
  f.db.mutate(f.s.research_id, "raise-limit", (m) => {
    m.research.limits.max_parallel_evaluations = 2;
  });
  const candidate = f.supervisor.service.validateWorker.bind(
    f.supervisor.service,
  );
  vi.spyOn(f.supervisor.service, "validateWorker").mockImplementationOnce(
    async (...args) => {
      const value = await candidate(...args);
      f.db.mutate(f.s.research_id, "lower-limit", (m) => {
        m.research.limits.max_parallel_evaluations = 1;
      });
      return value;
    },
  );
  f.enqueue(f.second, "waiting");
  f.pump();
  await f.idle();
  expect(f.queue.get("waiting")).toBeDefined();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
  f.db.mutate(f.s.research_id, "raise-again", (m) => {
    m.research.limits.max_parallel_evaluations = 2;
  });
  await f.until(() => expect(f.queue.get("waiting")).toBeUndefined());
  await f.idle();
  expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
});

it("does not admit a request when shutdown races candidate validation", async () => {
  const f = await queueFixture();
  const original = f.supervisor.service.validateWorker.bind(
    f.supervisor.service,
  );
  vi.spyOn(f.supervisor.service, "validateWorker").mockImplementation(
    async (...args) => {
      const candidate = await original(...args);
      f.supervisor.stop();
      return candidate;
    },
  );
  f.enqueue(f.first, "stopping");
  await f.until(() =>
    expect(f.errors.get("stopping")?.message).toContain("shutting down"),
  );
  await f.idle();
  expect(f.db.evaluations(f.s.research_id)).toEqual([]);
});

import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";
import { expect, it, vi } from "vitest";
import type { RunnerOptions } from "../../src/runner/main.js";
import { supervisorFixture } from "../support/supervisor.js";

async function fixture() {
  const started: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      started.push(options);
      await new Promise<void>((resolve) => {
        if (options.signal!.aborted) resolve();
        else
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          });
      });
    },
  });
  const launch = async (role: RunnerOptions["role"], reviewId?: string) => {
    const count = started.length;
    await f.internal.launch(
      role,
      role === "researcher" ? undefined : f.w.worker_id,
      reviewId,
      role === "reviewer" ? { commit: f.s.baseline.commit } : undefined,
    );
    await vi.waitFor(() => expect(started.length).toBe(count + 1));
    const options = started.at(-1)!;
    return {
      role,
      worker_id: role === "researcher" ? undefined : f.w.worker_id,
      token: options.token,
      nonce: options.nonce,
    };
  };
  return { ...f, started, launch };
}

it("puts Worker details before a multiline model error", async () => {
  const f = await fixture();
  const actor = await f.launch("worker");
  await f.internal.dispatch("worker-api-error", "api_error", {
    actor,
    error: "429 quota exhausted\nRetry later",
    operation: "request",
  });
  const notice = f.store.messages(f.s.research_id)[0]!.text;
  expect(notice)
    .toBe(`Worker ${f.w.worker_id} is waiting after a model request failed.
Description: ${f.w.description}
Branch: ${f.w.branch}
Worktree: ${f.w.worktree_path}
The Worker still occupies its slot. The original conversation and accepted background tasks are preserved. The user can pause and resume the research to retry the request.
Reason: 429 quota exhausted
Retry later`);
});

it("API errors retain the Reviewer, pending review call and Worker slot until global resume", async () => {
  const f = await fixture();
  f.supervisor.service.startReview(
    f.w.worker_id,
    { commit: f.s.baseline.commit },
    "review-1",
    "reviewer-1",
  );
  f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "request_review",
    {},
    "review-1",
  );
  const actor = await f.launch("reviewer", "review-1");
  await f.internal.dispatch("review-api-error", "api_error", {
    actor,
    error: "429 quota exhausted",
    operation: "request",
  });
  expect(f.supervisor.service.research().status).toBe("running");
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "reviewing",
    finished_at: null,
  });
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "api_error",
    review_id: "review-1",
    finished_at: null,
  });
  expect(f.store.response("review-1")!.finished_at).toBeNull();
  expect(f.supervisor.service.reservedWorkerIds().has(f.w.worker_id)).toBe(
    true,
  );
  const runtime = f.store.metadata<RoleRuntime>(
    "runtime:" + f.s.research_id + ":review:review-1",
  )!;
  expect(runtime.done).not.toBe(true);
  expect(f.internal.hasRoleTask(runtime)).toBe(true);
  const failedVersion = f.supervisor.service.research().state_version;
  await f.internal.dispatch("review-api-error-again", "api_error", {
    actor,
    error: "429 quota exhausted",
    operation: "request",
  });
  expect(f.supervisor.service.research().state_version).toBe(failedVersion);
  expect(f.store.messages(f.s.research_id)).toHaveLength(1);
  const notice = f.store.messages(f.s.research_id)[0]!.text;
  expect(notice)
    .toContain(`Worker ${f.w.worker_id} is waiting for Reviewer reviewer-1, whose model request failed.
Description: ${f.w.description}
Branch: ${f.w.branch}
Worktree: ${f.w.worktree_path}`);
  expect(notice.endsWith("Reason: 429 quota exhausted")).toBe(true);
  expect(notice).toContain("still occupies its slot");
  expect(notice).toContain("original conversation");
  expect(() => f.supervisor.service.resume("running-resume")).toThrow(
    "already running",
  );
  f.supervisor.service.pause("pause");
  f.supervisor.service.resume("resume");
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "running",
    review_id: "review-1",
    reviewer_id: "reviewer-1",
    last_error: null,
  });
  expect(f.store.worker(f.s.research_id, f.w.worker_id).last_error).toBeNull();
  expect(f.store.response("review-1")!.finished_at).toBeNull();
  expect(f.started).toHaveLength(1);
  expect(
    f.store.metadata<RoleRuntime>(
      "runtime:" + f.s.research_id + ":review:review-1",
    )!.nonce,
  ).toBe(runtime.nonce);
});

it("a waiting Reviewer is interrupted and its request is completed when its Worker is cancelled", async () => {
  const f = await fixture();
  f.supervisor.service.startReview(
    f.w.worker_id,
    { commit: f.s.baseline.commit },
    "review-cancel",
    "reviewer-cancel",
  );
  f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "request_review",
    {},
    "review-cancel",
  );
  const actor = await f.launch("reviewer", "review-cancel");
  await f.internal.dispatch("review-api-error", "api_error", {
    actor,
    error: "429",
    operation: "request",
  });
  f.supervisor.service.requestWorkerStop(
    f.w.worker_id,
    "No longer pursue this Worker",
    "stop-worker",
  );
  await f.internal.cancelWorker(f.store.worker(f.s.research_id, f.w.worker_id));
  await vi.waitFor(async () => {
    const runtime = f.store.metadata<RoleRuntime>(
      "runtime:" + f.s.research_id + ":review:review-cancel",
    )!;
    expect(f.internal.hasRoleTask(runtime)).toBe(false);
  });
  await f.internal.cancelWorker(f.store.worker(f.s.research_id, f.w.worker_id));
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    finished_at: expect.any(Number),
  });
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "cancelled",
    finished_at: expect.any(Number),
  });
  expect(f.store.response("review-cancel")).toMatchObject({
    error: "Worker cancelled by the Researcher",
    finished_at: expect.any(Number),
  });
});

it("Researcher API errors pause immediately without closing any role and resume keeps the same runtime", async () => {
  const f = await fixture();
  const actor = await f.launch("researcher");
  await f.internal.dispatch("root-api-error", "api_error", {
    actor,
    error: "API unavailable",
    operation: "request",
  });
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "researcher_error",
    researcher_status: "api_error",
    last_error: { message: "API unavailable" },
  });
  const runtime = f.store.metadata<RoleRuntime>(
    "runtime:" + f.s.research_id + ":researcher",
  )!;
  expect(runtime.done).not.toBe(true);
  expect(f.internal.hasRoleTask(runtime)).toBe(true);
  await f.internal.schedule();
  expect(f.started).toHaveLength(1);
  f.supervisor.service.resume("resume");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "running",
    researcher_status: "running",
    last_error: null,
  });
  expect(
    f.store.metadata<RoleRuntime>("runtime:" + f.s.research_id + ":researcher")!
      .nonce,
  ).toBe(runtime.nonce);
});

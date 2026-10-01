import { llmRequests } from "../../src/store/schema.js";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { processIdentity } from "../../src/process/identity.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import {
  finishResearchRun,
  reconcileStoppedResearch,
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/lifecycle.js";
import { prepareResearchReload } from "../../src/supervisor/reload.js";
import { ResearchService } from "../../src/supervisor/service.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import {
  supervisorFixture,
  workerFixture,
  deferred,
} from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it("settles an old owner's queued experiments on recovery without replaying their commands", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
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
        token: f.store.issueToken(f.s.research_id, "worker", f.w.worker_id),
        nonce: "old-session",
      },
      worker_id: f.w.worker_id,
      command: "must-not-run",
    },
    "old-admission",
  );
  f.internal.schedule = async () => {};
  const begin = vi.spyOn(f.supervisor.service, "beginEvaluation");
  const running = f.run();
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

it("repairs a dead owner without launching roles, and explicit reload preserves the refresh count", async () => {
  const runRole = vi.fn(async () => {});
  const f = await supervisorFixture({ runRole });
  const source = {
    file_path: "/saved/researcher.jsonl",
    session_id: "previous",
    leaf_id: "leaf",
    last_entry_id: "leaf",
    branch_hash: "a".repeat(64),
  };
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = "dead-owner";
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
    m.research.researcher_session = source;
    m.research.researcher_refresh_count = 4;
    f.store.saveWorker(m, { ...f.w, status: "running" });
  });
  f.store.setMetadata(supervisorRunKey(f.s.research_id, "dead-owner"), {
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
    supervisor_pid: null,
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
  const context = f.store.metadata<ResearcherContext>(
    researcherContextKey(f.s.research_id),
  )!;
  expect(context).toMatchObject({ kind: "reload", source });
  expect(context.notice).toContain("unclean_exit");
  expect(context.notice).toContain(f.w.worker_id);
  expect(runRole).not.toHaveBeenCalled();
});

it("never reconciles an owner whose process identity is still alive", async () => {
  const f = await supervisorFixture();
  const identity = await processIdentity(process.pid);
  f.store.mutate(f.s.research_id, "live_owner", (m) => {
    m.research.supervisor_instance_id = "alive";
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = identity;
  });
  const before = f.store.snapshot(f.s.research_id);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.snapshot(f.s.research_id)).toEqual(before);
});

it.each(["closed", "replaced"] as const)(
  "abandons delayed shutdown bookkeeping when its instance was %s",
  async (transition) => {
    const f = await supervisorFixture();
    f.store.mutate(f.s.research_id, "old_owner", (m) => {
      m.research.supervisor_instance_id = "old";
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
    f.onCleanup(async () => {
      release.resolve();
      await delayed.catch(() => {});
    });
    await inspecting.promise;
    if (transition === "closed") {
      await finishResearchRun(f.store, f.s.research_id, "old", "unclean_exit");
      prepareResearchReload(f.store, f.s.research_id);
    } else
      f.store.mutate(f.s.research_id, "replacement_owner", (m) => {
        m.research.supervisor_instance_id = "replacement";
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
  const f = await supervisorFixture();
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = "partial";
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
    f.store.saveWorker(m, { ...f.w, status: "running" });
  });
  f.store.mutate(f.s.research_id, "second_worker", (m) =>
    f.store.saveWorker(m, {
      ...workerFixture(f.s, "second"),
      status: "reviewing",
    }),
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
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "partial"),
    )?.exit,
  ).toBeUndefined();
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
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "partial"),
    ),
  ).toMatchObject({ exit: { reason: "unclean_exit" } });
});

it("preserves normal shutdown information on subsequent reconciliation and reload", async () => {
  const f = await supervisorFixture();
  const admin = f.store.issueToken(f.s.research_id, "admin");
  f.store.mutate(f.s.research_id, "owner", (m) => {
    m.research.supervisor_instance_id = "normal";
  });
  await finishResearchRun(f.store, f.s.research_id, "normal", "normal_exit");
  expect(f.store.capability(admin)).toBeUndefined();
  const state = f.store.getResearch(f.s.research_id);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.getResearch(f.s.research_id)).toEqual(state);
  prepareResearchReload(f.store, f.s.research_id);
  const context = f.store.metadata<ResearcherContext>(
    researcherContextKey(f.s.research_id),
  )!;
  expect(context.notice).toContain("normal_exit");
  expect(context.notice).not.toContain(
    "disappeared without completing shutdown",
  );
});

it("preserves live external request owners while releasing dead owners during reconciliation", async () => {
  const f = await supervisorFixture();
  f.store.mutate(f.s.research_id, "old_owner", (m) => {
    m.research.supervisor_instance_id = "dead-host";
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
  });
  f.store.orm
    .insert(llmRequests)
    .values([
      {
        id: "live-helper",
        research_id: f.s.research_id,
        owner_pid: process.pid,
        owner_start_identity: (await processIdentity(process.pid))!,
        source: "helper",
        status: "active",
        created_at: 1,
      },
      {
        id: "dead-host",
        research_id: f.s.research_id,
        owner_pid: 999999999,
        owner_start_identity: "gone",
        source: "researcher",
        status: "active",
        created_at: 1,
      },
    ])
    .run();
  await reconcileStoppedResearch(f.store, f.s.research_id);
  const rows = f.store.orm.select().from(llmRequests).all();
  expect(rows.find((r) => r.id === "live-helper")?.status).toBe("active");
  expect(rows.find((r) => r.id === "dead-host")).toBeUndefined();
});

it("recovers accepted Reviewer feedback from its completion receipt after later session updates", async () => {
  const f = await supervisorFixture();
  const reviewId = "round-1",
    candidate = "a".repeat(40);
  const session = {
    file_path: "/reviewer/session.jsonl",
    session_id: "reviewer-session",
    leaf_id: "feedback",
    last_entry_id: "feedback",
    branch_hash: "branch",
  };
  f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "request_review",
    {},
    reviewId,
  );
  const receipt = f.store.mutate(
    f.s.research_id,
    "implementation_reviewed",
    (m) => {
      const review: import("../../src/protocol/index.js").Review = {
        review_id: reviewId,
        reviewer_id: "reviewer",
        research_id: f.s.research_id,
        worker_id: f.w.worker_id,
        candidate_commit: candidate,
        run_boundary: 0,
        status: "completed",
        decision: "approved",
        feedback: "Evidence checked",
        session,
        created_at: 1,
        finished_at: 2,
        last_error: null,
      };
      f.store.saveReview(m, review);
      return review;
    },
    "reviewer-tool-call",
  );
  const updated = { ...session, last_entry_id: "usage", leaf_id: "usage" };
  f.store.mutate(f.s.research_id, "review_session_updated", (m) => {
    f.store.saveReview(m, { ...receipt.result, session: updated });
  });
  const seq = f.store.getResearch(f.s.research_id).state_version;
  const runtime: import("../../src/supervisor/main.js").Runtime = {
    role: "reviewer",
    worker_id: f.w.worker_id,
    request_id: reviewId,
    nonce: "nonce",
    token: f.store.issueToken(f.s.research_id, "reviewer", f.w.worker_id),
    pid: null,
    start_identity: null,
    launched_at: 1,
    exited_at: null,
    session: updated,
    candidate_commit: candidate,
  };
  const target = "review:" + reviewId;
  const internal = f.supervisor as unknown as {
    endReview(
      target: string,
      runtime: import("../../src/supervisor/main.js").Runtime,
      error: string,
    ): Promise<void>;
  };
  await internal.endReview(target, runtime, "Reviewer process exited");
  const response = f.store.response(reviewId)!;
  expect(response.error).toBeNull();
  expect(JSON.parse(response.result!)).toEqual({ ...receipt, duplicate: true });
  expect(f.store.getResearch(f.s.research_id).state_version).toBe(seq);
  expect(
    f.store.metadata<{ done: boolean }>(
      "runtime:" + f.s.research_id + ":" + target,
    )?.done,
  ).toBe(true);
});

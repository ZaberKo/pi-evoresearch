import { runtimeFixture } from "../support/runtime.js";
import { writeRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { expect, it } from "vitest";
import type { Review, SessionRef } from "../../src/protocol/index.js";
import { researchError } from "../../src/research-error.js";
import { ResearchService } from "../../src/supervisor/service.js";
import type { LiveAgent } from "../../src/supervisor/research-lifecycle.js";
import { researchTask } from "../../src/task/index.js";
import { supervisorFixture } from "../support/supervisor.js";
import { workerFixture } from "../support/research.js";
import { patchWorker } from "../support/worker-state.js";

async function fixture() {
  const f = await supervisorFixture();
  const live: LiveAgent[] = [];
  const service = new ResearchService(f.store, f.s.research_id, {
    liveAgents: () => live,
  });
  return { ...f, service, live };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function failResearcher(f: Fixture) {
  const error = researchError(
    "researcher",
    "run",
    new Error("Internal Agent failure"),
  );
  f.store.mutate(f.s.research_id, "researcher_failed", (m) =>
    f.service.lifecycle.researcherFailed(m, error),
  );
  return error;
}
function ready(f: Fixture) {
  f.store.mutate(f.s.research_id, "role_registered", (m) =>
    f.service.lifecycle.researcherReady(m),
  );
}
function review(
  f: Fixture,
  workerId: string,
  reviewId: string,
  status: Review["status"],
): Review {
  return {
    review_id: reviewId,
    reviewer_id: "reviewer-" + reviewId,
    research_id: f.s.research_id,
    worker_id: workerId,
    reviewed_commit: f.s.baseline.commit,
    status,
    decision: null,
    feedback: "",
    session: null,
    created_at: Date.now(),
    finished_at: null,
    last_error: null,
  };
}

it.each([false, true])(
  "Researcher failure immediately pauses all model requests while retaining work (active Worker: %s)",
  async (active) => {
    const f = await fixture();
    patchWorker(f.service, f.w.worker_id, {
      status: active ? "running" : "failed",
    });
    const worker = f.store.worker(f.s.research_id, f.w.worker_id);
    const error = failResearcher(f);
    expect(f.service.research()).toMatchObject({
      status: "paused",
      pause_reason: "researcher_error",
      researcher_status: "failed",
      last_error: error,
    });
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(worker);
    expect(f.store.messages(f.s.research_id)).toEqual([]);
  },
);

it("manual pause and resume do not wake an idle Researcher or overwrite Agent states", async () => {
  const f = await fixture();
  patchWorker(f.service, f.w.worker_id, { status: "running" });
  const worker = f.store.worker(f.s.research_id, f.w.worker_id);
  f.service.pause("pause");
  const paused = f.service.research();
  const events = f.store.events(f.s.research_id, 0);
  f.service.pause("pause-again");
  expect(f.service.research()).toEqual(paused);
  expect(f.store.events(f.s.research_id, 0)).toEqual(events);
  expect(f.service.pause("pause").duplicate).toBe(true);
  f.service.resume("resume");
  expect(f.service.research()).toMatchObject({
    status: "running",
    pause_reason: null,
    researcher_status: "idle",
  });
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(worker);
  expect(f.store.messages(f.s.research_id)).toEqual([]);
  expect(f.service.resume("resume").duplicate).toBe(true);
  expect(() => f.service.resume("new-resume")).toThrow("already running");
});

it.each(["queue", "steer"] as const)(
  "rejects %s input while paused and while the Researcher is unavailable",
  async (mode) => {
    const f = await fixture();
    f.service.pause();
    expect(() => f.service.message("Continue", mode, "paused-input")).toThrow(
      "input is unavailable",
    );
    failResearcher(f);
    expect(() => f.service.message("Continue", mode, "failed-input")).toThrow(
      "input is unavailable",
    );
    f.service.resume("recover");
    expect(() => f.service.message("Continue", mode, "starting-input")).toThrow(
      "input is unavailable",
    );
    ready(f);
    f.service.message("Continue", mode, "accepted-input");
    expect(
      f.store
        .messages(f.s.research_id)
        .some((m) => m.kind === "user" && m.text === "Continue"),
    ).toBe(true);
  },
);

it("internal recovery releases all requests at resume, retains the original session and respects a later user pause", async () => {
  const f = await fixture();
  const source: SessionRef = {
    file_path: "/original/session.jsonl",
    session_id: "same-session",
    leaf_id: "leaf",
    last_entry_id: "leaf",
    branch_hash: "a".repeat(64),
  };
  f.store.mutate(f.s.research_id, "source_fixture", (m) => {
    m.research.researcher_session = source;
  });
  const error = failResearcher(f);
  f.service.resume("recover");
  expect(f.service.research()).toMatchObject({
    status: "running",
    researcher_status: "starting",
    researcher_session: source,
    last_error: error,
  });
  expect(
    f.store.metadata("researcher_context:" + f.s.research_id),
  ).toBeUndefined();
  expect(f.service.resume("recover").duplicate).toBe(true);
  expect(() => f.service.resume("repeat-recover")).toThrow("already running");
  f.service.pause("pause-during-recovery");
  const paused = f.service.research();
  f.service.pause("duplicate-pause");
  expect(f.service.research()).toEqual(paused);
  ready(f);
  expect(f.service.research()).toMatchObject({
    status: "paused",
    researcher_status: "idle",
    last_error: null,
    researcher_session: source,
  });
  f.service.resume("resume-after-user-pause");
  expect(f.service.research().status).toBe("running");
  expect(f.store.messages(f.s.research_id)).toHaveLength(0);
});

it.each(["api_error", "failed"] as const)(
  "resume with Researcher %s restores multiple live API-suspended Workers and Reviewers without waiting for root readiness or reviving history",
  async (rootStatus) => {
    const f = await fixture();
    for (const workerId of [f.w.worker_id, "worker-two", "historical-worker"]) {
      const worker =
        workerId === f.w.worker_id ? f.w : workerFixture(f.s, workerId);
      f.store.mutate(f.s.research_id, "worker_api_fixture", (m) =>
        f.store.saveWorker(m, { ...worker, status: "api_error" }),
      );
      const pending = review(f, workerId, "review-" + workerId, "api_error");
      f.store.mutate(f.s.research_id, "review_api_fixture", (m) =>
        f.store.saveReview(m, pending),
      );
      if (workerId !== "historical-worker") {
        f.live.push({ role: "worker", worker_id: workerId });
        f.live.push({
          role: "reviewer",
          worker_id: workerId,
          review_id: pending.review_id,
        });
      }
    }
    if (rootStatus === "api_error") {
      f.live.push({ role: "researcher" });
      f.store.mutate(f.s.research_id, "researcher_api_fixture", (m) => {
        f.service.lifecycle.researcherApiError(
          m,
          researchError("researcher", "request", new Error("429")),
        );
      });
    } else failResearcher(f);
    const startSeq = f.service.research().state_version;
    f.service.resume("restore-live-roles");
    expect(f.service.research()).toMatchObject({
      status: "running",
      researcher_status: rootStatus === "failed" ? "starting" : "running",
      ...(rootStatus === "api_error" ? { last_error: null } : {}),
    });
    for (const workerId of [f.w.worker_id, "worker-two"]) {
      expect(f.store.worker(f.s.research_id, workerId)).toMatchObject({
        status: "reviewing",
        finished_at: null,
      });
      expect(f.store.reviews(f.s.research_id, workerId)[0]).toMatchObject({
        status: "running",
        finished_at: null,
      });
    }
    expect(f.store.worker(f.s.research_id, "historical-worker").status).toBe(
      "api_error",
    );
    expect(
      f.store.reviews(f.s.research_id, "historical-worker")[0]!.status,
    ).toBe("api_error");
    const notice = f.store.messages(f.s.research_id)[0]!;
    expect(notice.kind).toBe("resume");
    if (rootStatus === "api_error") expect(notice.text).toContain("Researcher");
    else {
      expect(notice.text).not.toContain("Research has resumed");
      expect(notice.text).not.toContain("Researcher process");
    }
    expect(notice.text).toContain("worker-two");
    expect(notice.text).not.toContain("historical-worker");
    // Intermediate history remains paused; the final event releases all requests.
    for (
      let seq = startSeq + 1;
      seq < f.service.research().state_version;
      seq++
    )
      expect(f.store.snapshot(f.s.research_id, seq).research.status).toBe(
        "paused",
      );
    const after = f.service.research();
    expect(f.service.resume("restore-live-roles").duplicate).toBe(true);
    expect(f.service.research()).toEqual(after);
  },
);

it("an unavailable API-error Researcher cannot be resurrected from its database status", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "api_fixture", (m) =>
    f.service.lifecycle.researcherApiError(
      m,
      researchError("researcher", "request", new Error("429")),
    ),
  );
  expect(() => f.service.resume("stale-runtime")).toThrow(
    "process is no longer available",
  );
  expect(f.service.research()).toMatchObject({
    status: "paused",
    researcher_status: "api_error",
  });
});

it.each([false, true])(
  "exhausted launch budgets do not prevent existing Agents resuming (Researcher failed: %s)",
  async (failed) => {
    const f = await fixture();
    f.store.mutate(f.s.research_id, "budget_fixture", (m) => {
      m.research.worker_launches = 2;
      m.research.limits.max_proposals = 2;
      m.research.limits.max_walltime = 1;
      m.research.created_at = Date.now() - 5000;
    });
    if (failed) failResearcher(f);
    else f.service.pause();
    f.service.resume("resume-with-exhausted-admission");
    if (failed) ready(f);
    expect(f.service.research()).toMatchObject({
      status: "running",
      limits: { max_proposals: 2, max_walltime: 1 },
      worker_launches: 2,
    });
  },
);

it("resume accepts limit changes but rejects a different research task", async () => {
  const f = await fixture();
  f.service.pause();
  const task = structuredClone(researchTask(f.s));
  task.limits.max_proposals = 4;
  task.comparison_hash = "different-task";
  expect(() => f.service.resume("different-task", task)).toThrow("preserve");
  task.comparison_hash = researchTask(f.s).comparison_hash;
  f.service.resume("new-limits", task);
  expect(f.service.research().limits.max_proposals).toBe(4);
});

it("an unconfirmed cleanup blocks internal Researcher recovery", async () => {
  const f = await fixture();
  failResearcher(f);
  writeRoleRuntime(f.store, f.s.research_id, "researcher", {
    ...runtimeFixture("researcher"),
    cleanup: {
      status: "unconfirmed",
      error: "Cannot confirm process termination",
    },
  });
  expect(() => f.service.resume("unconfirmed")).toThrow("Cannot confirm");
  expect(f.service.research().researcher_status).toBe("failed");
});

it("stopped research rejects both pause and resume", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "stopped_fixture", (m) => {
    m.research.status = "stopped";
  });
  expect(() => f.service.pause()).toThrow("stopped and is read-only");
  expect(() => f.service.resume()).toThrow("stopped and is read-only");
});

it("resume releases a paused initial Researcher without restarting its unfinished initialization", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "initializing_fixture", (m) => {
    m.research.researcher_status = "starting";
    m.research.last_error = null;
  });
  f.service.pause("pause-startup");
  f.service.resume("resume-startup");
  expect(f.service.research()).toMatchObject({
    status: "running",
    researcher_status: "starting",
    last_error: null,
  });
  expect(f.store.messages(f.s.research_id)).toEqual([]);
  ready(f);
  expect(f.service.research()).toMatchObject({
    status: "running",
    researcher_status: "idle",
  });
});

it("failure recovery still releases after a Supervisor cleanup diagnostic replaces the original error", async () => {
  const f = await fixture();
  failResearcher(f);
  f.store.mutate(f.s.research_id, "cleanup_diagnostic", (m) => {
    m.research.last_error = researchError(
      "supervisor",
      "cleanup",
      new Error("The previous process is now closed"),
    );
  });
  f.service.resume("recover-with-diagnostic");
  expect(() => f.service.resume("repeat-recovery")).toThrow("already running");
  ready(f);
  expect(f.service.research()).toMatchObject({
    status: "running",
    researcher_status: "idle",
    last_error: null,
  });
});

it("notifies an idle Researcher only when resume actually changes its limits", async () => {
  const f = await fixture();
  const task = structuredClone(researchTask(f.service.research()));
  const originalTask = f.service.research().research_instructions;
  f.service.pause("pause-same-limits");
  f.service.resume("resume-same-limits", task);
  expect(f.store.messages(f.s.research_id)).toEqual([]);
  task.limits.max_proposals = 8;
  f.service.pause("pause-new-limits");
  f.service.resume("resume-new-limits", task);
  expect(f.store.messages(f.s.research_id)).toHaveLength(1);
  expect(f.store.messages(f.s.research_id)[0]).toMatchObject({
    kind: "resume",
  });
  expect(f.store.messages(f.s.research_id)[0]!.text).toContain(
    '"max_proposals": 8',
  );
  expect(f.service.research().research_instructions).toEqual(originalTask);
});

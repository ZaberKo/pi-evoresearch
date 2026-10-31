import { patchWorker } from "../support/worker-state.js";
import { expect, it, vi } from "vitest";
import type { SessionRef } from "../../src/protocol/index.js";
import { researchError } from "../../src/research-error.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import { researchTask } from "../../src/task/index.js";
import { supervisorFixture } from "../support/supervisor.js";

type Fixture = Awaited<ReturnType<typeof supervisorFixture>>;

async function fixture(activeWorker = false) {
  const f = await supervisorFixture();
  patchWorker(f.supervisor.service, f.w.worker_id, {
    status: activeWorker ? "running" : "failed",
  });
  return f;
}

function failResearcher(f: Fixture, message = "Researcher request failed") {
  const error = researchError("researcher", "run", new Error(message));
  f.store.mutate(f.s.research_id, "researcher_failed", (m) => {
    f.supervisor.service.lifecycle.researcherFailed(m, error);
  });
  return error;
}

function context(f: Fixture) {
  return f.store.metadata<ResearcherContext>(
    researcherContextKey(f.s.research_id),
  );
}

function registerRecoveredResearcher(f: Fixture, requestId: string) {
  // Scheduling moves the accepted retry to starting before the new role registers.
  f.store.mutate(f.s.research_id, "researcher_initializing", (m) => {
    m.research.researcher_status = "starting";
  });
  f.store.mutate(f.s.research_id, "role_registered", (m) => {
    f.supervisor.service.lifecycle.researcherReady(
      m,
      requestId,
      "recovered-session",
    );
  });
}

it.each([false, true])(
  "Researcher failure pauses dispatch while preserving accepted work (active Worker: %s)",
  async (activeWorker) => {
    const f = await fixture(activeWorker);
    const worker = f.store.worker(f.s.research_id, f.w.worker_id);
    const error = failResearcher(f);
    expect(f.supervisor.service.research()).toMatchObject({
      status: activeWorker ? "pausing" : "paused",
      pause_reason: "researcher_failed",
      researcher_status: "failed",
      last_error: error,
    });
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(worker);
    expect(f.store.messages(f.s.research_id)).toEqual([]);
    if (activeWorker) {
      f.supervisor.service.workerProblem(
        f.w.worker_id,
        "Worker request failed",
        "failed",
        "worker",
        "run",
      );
      expect(f.supervisor.service.research()).toMatchObject({
        status: "paused",
        pause_reason: "researcher_failed",
        researcher_status: "failed",
        last_error: error,
      });
    }
  },
);

it.each(["queue", "steer"] as const)(
  "rejects %s input to a failed Researcher without queueing an unconsumable message",
  async (mode) => {
    const f = await fixture();
    f.supervisor.service.message("Already accepted", "queue", "before-failure");
    failResearcher(f, "HTTP 429: API quota exhausted after retries");
    const research = f.supervisor.service.research();
    const messages = f.store.messages(f.s.research_id);
    expect(() =>
      f.supervisor.service.message("Continue", mode, "failed-input"),
    ).toThrow(/Researcher.*failed.*\/evoresearch resume/);
    expect(f.supervisor.service.research()).toEqual(research);
    expect(f.store.messages(f.s.research_id)).toEqual(messages);

    f.supervisor.service.resume("recover-input");
    registerRecoveredResearcher(f, "recover-input");
    f.supervisor.service.message("Continue", mode, "recovered-input");
    expect(f.store.messages(f.s.research_id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "Continue", mode }),
      ]),
    );
  },
);

it("accepts input to a healthy paused Researcher without resuming Worker admission", async () => {
  const f = await fixture();
  f.supervisor.service.pause("user", "pause-input");
  f.supervisor.service.message(
    "Summarize current results",
    "queue",
    "paused-input",
  );
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "user",
    researcher_status: "idle",
  });
  expect(f.store.messages(f.s.research_id)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "user",
        text: "Summarize current results",
      }),
    ]),
  );
});

it.each([false, true])(
  "repeated user pauses produce no duplicate event or inbox message (active Worker: %s)",
  async (activeWorker) => {
    const f = await fixture(activeWorker);
    failResearcher(f);
    const before = f.supervisor.service.research();
    const events = f.store.events(f.s.research_id, 0);
    const inbox = f.store.messages(f.s.research_id);
    const result = f.supervisor.service.pause("user", "first-pause");
    f.supervisor.service.pause("user", "second-pause");
    expect(result.seq).toBe(before.state_version);
    expect(f.supervisor.service.pause("user", "first-pause").duplicate).toBe(
      true,
    );
    expect(f.supervisor.service.research()).toEqual(before);
    expect(f.store.events(f.s.research_id, 0)).toEqual(events);
    expect(f.store.messages(f.s.research_id)).toEqual(inbox);
  },
);

it.each([false, true])(
  "a healthy Researcher resumes its existing conversation and accepted Workers (active Worker: %s)",
  async (activeWorker) => {
    const f = await fixture(activeWorker);
    f.supervisor.service.pause("user", "pause-before-resume");
    const worker = f.store.worker(f.s.research_id, f.w.worker_id);
    f.supervisor.service.resume("healthy-resume");
    expect(f.supervisor.service.research()).toMatchObject({
      status: "running",
      pause_reason: null,
      researcher_status: "idle",
    });
    expect(context(f)).toBeUndefined();
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(worker);
    const inbox = f.store.messages(f.s.research_id);
    expect(inbox.filter((message) => message.kind === "resume")).toMatchObject([
      { text: expect.stringContaining("Research has resumed"), mode: "queue" },
    ]);
    expect(f.supervisor.service.resume("healthy-resume").duplicate).toBe(true);
    expect(f.store.messages(f.s.research_id)).toEqual(inbox);
    expect(() => f.supervisor.service.resume("another-resume")).toThrow(
      "already running",
    );
  },
);

it("failed Researcher recovery retains the pause, error and source until registration commits", async () => {
  const f = await fixture();
  const source: SessionRef = {
    file_path: "/native/failed-researcher.jsonl",
    session_id: "failed-session",
    leaf_id: "last-response",
    last_entry_id: "last-response",
    branch_hash: "a".repeat(64),
  };
  f.store.mutate(f.s.research_id, "source_fixture", (m) => {
    m.research.researcher_session = source;
    m.research.worker_launches = 3;
  });
  const error = failResearcher(f);
  const worker = f.store.worker(f.s.research_id, f.w.worker_id);
  const inbox = f.store.messages(f.s.research_id);
  f.supervisor.service.resume("recover-researcher");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "researcher_failed",
    researcher_status: "refresh_pending",
    researcher_session: source,
    last_error: error,
    worker_launches: 3,
  });
  expect(context(f)).toMatchObject({
    request_id: "recover-researcher",
    kind: "retry",
    source,
    resume_dispatch: true,
  });
  expect(f.store.messages(f.s.research_id)).toEqual(inbox);
  expect(() => f.supervisor.service.resume("retry-while-pending")).toThrow(
    "already rebuilding",
  );
  registerRecoveredResearcher(f, "recover-researcher");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "running",
    pause_reason: null,
    researcher_status: "idle",
    researcher_refresh_count: 0,
    worker_launches: 3,
    last_error: null,
  });
  expect(context(f)).toMatchObject({
    source,
    applied_session_id: "recovered-session",
    resume_dispatch: false,
  });
  expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(worker);
  const resume = f.store
    .messages(f.s.research_id)
    .find((m) => m.kind === "resume")!;
  expect(resume.mode).toBe("queue");
  expect(resume.text).toContain("supplied summary and current records");
  expect(resume.text).not.toContain(error.message);
  const registered = f.supervisor.service.research();
  f.store.mutate(f.s.research_id, "role_registered_again", (m) => {
    f.supervisor.service.lifecycle.researcherReady(
      m,
      "recover-researcher",
      "recovered-session",
    );
  });
  expect(f.supervisor.service.research()).toEqual(registered);
  expect(
    f.store.messages(f.s.research_id).filter((m) => m.kind === "resume"),
  ).toHaveLength(1);
});

it.each(["starting", "refresh_pending"] as const)(
  "resume rejects a Researcher that is already %s without changing state",
  async (researcherStatus) => {
    const f = await fixture();
    f.supervisor.service.pause("user");
    f.store.mutate(f.s.research_id, "initialization_fixture", (m) => {
      m.research.researcher_status = researcherStatus;
    });
    const before = f.supervisor.service.research();
    const inbox = f.store.messages(f.s.research_id);
    expect(() =>
      f.supervisor.service.resume("duplicate-initialization"),
    ).toThrow("already rebuilding");
    expect(f.supervisor.service.research()).toEqual(before);
    expect(f.store.messages(f.s.research_id)).toEqual(inbox);
    expect(context(f)).toBeUndefined();
  },
);

it("a new user pause during recovery cancels dispatch resume without cancelling context recovery", async () => {
  const f = await fixture();
  failResearcher(f);
  f.supervisor.service.resume("recovery-to-pause");
  const inbox = f.store.messages(f.s.research_id);
  f.supervisor.service.pause("user", "pause-during-recovery");
  expect(context(f)).toMatchObject({
    request_id: "recovery-to-pause",
    resume_dispatch: false,
  });
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "user",
    researcher_status: "refresh_pending",
  });
  const paused = f.supervisor.service.research();
  f.supervisor.service.pause("user", "pause-again-during-recovery");
  expect(f.supervisor.service.research()).toEqual(paused);
  expect(f.store.messages(f.s.research_id)).toEqual(inbox);
  registerRecoveredResearcher(f, "recovery-to-pause");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "user",
    researcher_status: "idle",
    last_error: null,
  });
  expect(f.store.messages(f.s.research_id)).toEqual(inbox);
});

it("a failed recovery remains paused and can retry from the same usable source", async () => {
  const f = await fixture();
  const source: SessionRef = {
    file_path: "/native/usable-researcher.jsonl",
    session_id: "usable-session",
    leaf_id: "last-source-entry",
    last_entry_id: "last-source-entry",
    branch_hash: "b".repeat(64),
  };
  f.store.setMetadata(researcherContextKey(f.s.research_id), {
    request_id: "old-transition",
    kind: "retry",
    source,
  } satisfies ResearcherContext);
  failResearcher(f);
  f.supervisor.service.resume("first-recovery");
  const retryError = failResearcher(f, "Summary initialization failed");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    researcher_status: "failed",
    last_error: retryError,
  });
  expect(context(f)).toMatchObject({ source, resume_dispatch: false });
  f.supervisor.service.resume("second-recovery");
  expect(context(f)).toMatchObject({
    request_id: "second-recovery",
    source,
    resume_dispatch: true,
  });
  expect(f.supervisor.service.research().last_error).toEqual(retryError);
  expect(
    f.store.messages(f.s.research_id).filter((m) => m.kind === "resume"),
  ).toHaveLength(0);
});

it("walltime expiring during recovery keeps the initialized Researcher paused", async () => {
  const f = await fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(f.s.created_at);
  f.store.mutate(f.s.research_id, "walltime_fixture", (m) => {
    m.research.limits.max_walltime = 1;
  });
  failResearcher(f);
  f.supervisor.service.resume("recovery-near-deadline");
  clock.mockReturnValue(f.s.created_at + 1001);
  registerRecoveredResearcher(f, "recovery-near-deadline");
  expect(f.supervisor.service.research()).toMatchObject({
    status: "paused",
    pause_reason: "budget",
    researcher_status: "idle",
    last_error: null,
  });
  expect(
    f.store.messages(f.s.research_id).filter((m) => m.kind === "resume"),
  ).toHaveLength(0);
  expect(f.store.messages(f.s.research_id).at(-1)).toMatchObject({
    kind: "pause",
    mode: "queue",
    text: expect.stringContaining("budget is exhausted"),
  });
});

it.each([false, true])(
  "exhausted budgets block resume without clearing errors or altering limits (failed Researcher: %s)",
  async (failedResearcher) => {
    const f = await fixture();
    if (failedResearcher) failResearcher(f);
    else f.supervisor.service.pause("budget");
    f.store.mutate(f.s.research_id, "budget_fixture", (m) => {
      m.research.limits.max_proposals = 2;
      m.research.worker_launches = 2;
    });
    const before = f.supervisor.service.research();
    const inbox = f.store.messages(f.s.research_id);
    const task = structuredClone(researchTask(before));
    task.limits.max_proposals = 2;
    task.limits.max_concurrent_workers = 5;
    expect(() =>
      f.supervisor.service.resume("unchanged-exhausted-budget"),
    ).toThrow("budget is exhausted");
    expect(() => f.supervisor.service.resume("still-exhausted", task)).toThrow(
      "budget is exhausted",
    );
    expect(f.supervisor.service.research()).toEqual(before);
    expect(f.store.messages(f.s.research_id)).toEqual(inbox);
    expect(context(f)).toBeUndefined();
    task.limits.max_proposals = 3;
    f.supervisor.service.resume("increased-budget", task);
    expect(f.supervisor.service.research()).toMatchObject({
      status: failedResearcher ? "paused" : "running",
      researcher_status: failedResearcher ? "refresh_pending" : "idle",
      worker_launches: 2,
      limits: { max_proposals: 3, max_concurrent_workers: 5 },
    });
  },
);

it("unconfirmed Researcher cleanup blocks recovery before altering state", async () => {
  const f = await fixture();
  failResearcher(f);
  f.store.setMetadata("runtime:" + f.s.research_id + ":researcher", {
    cleanup: { status: "unconfirmed", error: "Old child may still be alive" },
  });
  const before = f.supervisor.service.research();
  const inbox = f.store.messages(f.s.research_id);
  expect(() => f.supervisor.service.resume("cleanup-not-confirmed")).toThrow(
    "Old child may still be alive",
  );
  expect(f.supervisor.service.research()).toEqual(before);
  expect(f.store.messages(f.s.research_id)).toEqual(inbox);
  expect(context(f)).toBeUndefined();
});

it("stopped research rejects both pause and resume and ignores late Researcher failures", async () => {
  const f = await fixture();
  f.store.mutate(f.s.research_id, "stopped_fixture", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  const before = f.supervisor.service.research();
  expect(() => f.supervisor.service.pause("user", "pause-stopped")).toThrow(
    "read-only",
  );
  expect(() => f.supervisor.service.resume("resume-stopped")).toThrow(
    "read-only",
  );
  failResearcher(f, "Late disconnected role failure");
  expect(f.supervisor.service.research()).toEqual(before);
  expect(f.store.messages(f.s.research_id)).toEqual([]);
});

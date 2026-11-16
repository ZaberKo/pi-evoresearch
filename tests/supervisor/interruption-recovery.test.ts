import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git, head, readAt } from "../../src/git.js";
import {
  archiveRunOutputs,
  runOutputRef,
} from "../../src/evaluation/run-archive.js";
import type { Evaluation } from "../../src/protocol/index.js";
import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { reference } from "../../src/pi/session-records.js";
import { usageScopeType } from "../../src/pi/usage.js";
import { processIdentity } from "../../src/process/identity.js";
import { withCommandGuard } from "../../src/resources/commands.js";
import type { ProcessGuard } from "../../src/resources/process-guard.js";
import { llmRequests } from "../../src/store/schema.js";
import * as processes from "../../src/supervisor/processes.js";
import {
  finishResearchRun,
  finishUnstartedResearch,
  reconcileStoppedResearch,
} from "../../src/supervisor/recovery.js";
import { prepareResearchReload } from "../../src/supervisor/reload.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { workerFixture } from "../support/research.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("freezes crash duration from the last native activity before recovery, ignoring torn writes and later shutdown output", async () => {
  const f = await supervisorFixture();
  const start = f.s.created_at;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start + 10_000);
  const manager = SessionManager.create(f.root, f.root);
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  f.store.mutate(f.s.research_id, "dead_owner", (m) => {
    m.research.supervisor_instance_id = "dead";
    m.research.supervisor_pid = 999999999;
    m.research.researcher_session = reference(manager);
  });
  vi.setSystemTime(start + 60_000);
  manager.appendMessage(fauxAssistantMessage("Last durable reply"));
  appendFileSync(
    manager.getSessionFile()!,
    '{"type":"message","timestamp":"2099-01-01',
  );
  vi.setSystemTime(start + 86_400_000);
  vi.spyOn(processes, "waitForRoleProcesses").mockImplementation(async () => {
    // An orphan can still flush a cancellation message during recovery.
    appendFileSync(manager.getSessionFile()!, "\n");
    manager.appendMessage(fauxAssistantMessage("Orphan shutdown output"));
  });
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(true);
  const final = f.store.snapshot(f.s.research_id);
  expect(final.timing).toMatchObject({
    stopped_at: start + 60_000,
    stop_time_estimated: true,
  });
  expect(
    f.store.metadata<SupervisorRun>(supervisorRunKey(f.s.research_id, "dead"))
      ?.exit,
  ).toEqual({
    reason: "unclean_exit",
    recorded_at: new Date(start + 86_400_000).toISOString(),
  });
  expect(
    f.store.metadata<SupervisorRun>(supervisorRunKey(f.s.research_id, "dead"))
      ?.last_activity_at,
  ).toBe(new Date(start + 60_000).toISOString());
  vi.setSystemTime(start + 172_800_000);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.snapshot(f.s.research_id).timing).toEqual(final.timing);
  expect(f.store.snapshot(f.s.research_id, final.as_of_seq).timing).toEqual(
    final.timing,
  );
});

it("keeps the pre-drain crash estimate when repair fails and retries after cancellation output", async () => {
  const f = await supervisorFixture();
  const start = f.s.created_at;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start + 60_000);
  const manager = SessionManager.create(f.root, f.root);
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  manager.appendMessage(fauxAssistantMessage("Last real work"));
  f.store.mutate(f.s.research_id, "dead_owner", (m) => {
    m.research.supervisor_instance_id = "retry";
    m.research.supervisor_pid = 999999999;
    m.research.researcher_session = reference(manager);
  });
  vi.setSystemTime(start + 86_400_000);
  vi.spyOn(processes, "waitForRoleProcesses").mockImplementationOnce(
    async () => {
      manager.appendMessage(
        fauxAssistantMessage("Recovery cancellation output"),
      );
      throw new Error("Cleanup still pending");
    },
  );
  await expect(
    reconcileStoppedResearch(f.store, f.s.research_id),
  ).rejects.toThrow("Cleanup still pending");
  expect(f.store.getResearch(f.s.research_id).status).toBe("running");
  vi.setSystemTime(start + 172_800_000);
  await reconcileStoppedResearch(f.store, f.s.research_id);
  expect(f.store.snapshot(f.s.research_id).timing.stopped_at).toBe(
    start + 60_000,
  );
});

it("closes a confirmed failed launch without inventing a Supervisor instance, and fences competing starts", async () => {
  const f = await supervisorFixture();
  f.store.mutate(f.s.research_id, "new_research", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  const before = f.store.getResearch(f.s.research_id).state_version;
  const clock = vi.spyOn(Date, "now").mockReturnValue(f.s.created_at + 1000);
  expect(
    finishUnstartedResearch(
      f.store,
      f.s.research_id,
      before - 1,
      "stale failure",
    ),
  ).toBe(false);
  expect(
    finishUnstartedResearch(
      f.store,
      f.s.research_id,
      before,
      "permission denied",
    ),
  ).toBe(true);
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "stopped",
    supervisor_instance_id: null,
    last_error: {
      operation: "startup",
      message: "Research startup failed: permission denied",
    },
  });
  expect(f.store.snapshot(f.s.research_id).timing.stopped_at).toBe(
    f.s.created_at + 1000,
  );
  clock.mockReturnValue(f.s.created_at + 86_400_000);
  expect(
    finishUnstartedResearch(f.store, f.s.research_id, before, "retry"),
  ).toBe(false);
  expect(f.store.snapshot(f.s.research_id).timing.stopped_at).toBe(
    f.s.created_at + 1000,
  );
});

it("uses the last persisted event when native files are missing", async () => {
  const f = await supervisorFixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(f.s.created_at + 60_000);
  f.store.mutate(f.s.research_id, "last_activity", (m) => {
    m.research.supervisor_instance_id = "dead";
    m.research.supervisor_pid = 999999999;
    m.research.researcher_session = {
      file_path: "/missing/session.jsonl",
      session_id: "missing",
      leaf_id: null,
      last_entry_id: null,
      branch_hash: "a".repeat(64),
    };
  });
  clock.mockReturnValue(f.s.created_at + 86_400_000);
  await reconcileStoppedResearch(f.store, f.s.research_id);
  expect(f.store.snapshot(f.s.research_id).timing).toMatchObject({
    stopped_at: f.s.created_at + 60_000,
    stop_time_estimated: true,
  });
});

it("settles an old owner's queued experiments on recovery without replaying their commands", async () => {
  const ready = deferred<void>();
  const f = await supervisorFixture({
    onReady: () => ready.resolve(),
    shellGuard: { close: async () => {} } as unknown as ProcessGuard,
  });
  f.store.mutate(f.s.research_id, "dead_owner", (m) => {
    m.research.supervisor_instance_id = "old-instance";
    m.research.supervisor_pid = 999999999;
    m.research.supervisor_start_identity = "gone";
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
      "without a completed shutdown record",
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
  expect(context.notice).toContain(
    "Continue from the summary and current records.",
  );
  expect(context.notice).not.toContain(f.w.worker_id);
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "dead-owner"),
    )?.exit?.reason,
  ).toBe("unclean_exit");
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
    f.store.orm
      .insert(llmRequests)
      .values({
        id: "old-request",
        research_id: f.s.research_id,
        owner_pid: 999999998,
        owner_start_identity: "gone",
        source: "researcher",
        status: "active",
        created_at: 1,
      })
      .run();
    const actualProbe = processes.researchOwnerState;
    let delayedOnce = false;
    vi.spyOn(processes, "researchOwnerState").mockImplementation(
      async (owner) => {
        if (owner.supervisor_pid === 999999998 && !delayedOnce) {
          delayedOnce = true;
          inspecting.resolve();
          await release.promise;
        }
        return actualProbe(owner);
      },
    );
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

it("rolls back the complete repair on failure, then commits all records and events together", async () => {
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

      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: f.s.research_id,
      worker_id: "second",
      status: "running",
      reviewed_commit: "a".repeat(40),

      feedback: "",
      session: null,
      created_at: Date.now(),
      finished_at: null,
      last_error: null,
    });
  });
  f.store.mutate(f.s.research_id, "evaluation_started", (m) =>
    f.store.saveEvaluation(m, {
      evaluation_id: "interrupted-run",
      research_id: f.s.research_id,
      worker_id: f.w.worker_id,
      run_number: 1,
      output_directory: "run-1",
      code_commit: "a".repeat(40),
      output_commit: null,
      archive_error: null,
      command: "run",
      status: "running",
      created_at: 1,
      finished_at: null,
      pid: 999999999,
      process_start_identity: "gone",
      exit_code: null,
      metrics: null,
      log_path: "execution.log",
      error: "Original error",
    }),
  );
  const admin = f.store.issueToken(f.s.research_id, "admin");
  const roleTokens = ["researcher", "worker", "reviewer"].map((role) =>
    f.store.issueToken(f.s.research_id, role, f.w.worker_id),
  );
  const request = f.store.enqueue(
    f.s.research_id,
    "supervisor",
    "launch",
    {},
    "unanswered",
  );
  const runtimeKey = "runtime:" + f.s.research_id + ":" + f.w.worker_id;
  f.store.setMetadata(runtimeKey, {
    nonce: "old",
    role: "worker",
    done: false,
    launched_at: "original",
  });
  f.store.orm
    .insert(llmRequests)
    .values({
      id: "dead-llm",
      research_id: f.s.research_id,
      owner_pid: 999999999,
      owner_start_identity: "gone",
      source: "worker",
      status: "active",
      created_at: 1,
    })
    .run();
  const key = supervisorRunKey(f.s.research_id, "partial");
  const save = f.store.setMetadata.bind(f.store);
  const before = f.store.snapshot(f.s.research_id);
  const beforeRequest = f.store.response(request);
  // Fail the final write, after entities, queues, capabilities and runtimes changed.
  const injected = vi
    .spyOn(f.store, "setMetadata")
    .mockImplementation((name, value) => {
      if (name === key && (value as SupervisorRun).exit)
        throw new Error("interrupted again");
      return save(name, value);
    });
  await expect(
    reconcileStoppedResearch(f.store, f.s.research_id),
  ).rejects.toThrow("interrupted again");
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "partial"),
    )?.exit,
  ).toBeUndefined();
  expect(f.store.snapshot(f.s.research_id)).toEqual(before);
  expect(f.store.response(request)).toEqual(beforeRequest);
  expect(f.store.metadata(runtimeKey)).toMatchObject({ done: false });
  expect(f.store.capability(admin)).toBeDefined();
  for (const token of roleTokens)
    expect(f.store.capability(token)).toBeDefined();
  injected.mockRestore();
  await reconcileStoppedResearch(f.store, f.s.research_id);
  expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
    "interrupted",
  );
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    last_error: { operation: "reconcile_interruption" },
    finished_at: expect.any(Number),
  });
  expect(f.store.worker(f.s.research_id, "second").status).toBe("interrupted");
  expect(
    f.store.metadata<SupervisorRun>(
      supervisorRunKey(f.s.research_id, "partial"),
    ),
  ).toMatchObject({ exit: { reason: "unclean_exit" } });
  expect(f.store.response(request)?.error_code).toBe("request_cancelled");
  expect(f.store.metadata(runtimeKey)).toMatchObject({
    done: true,
    error: expect.any(String),
    launched_at: "original",
  });
  expect(f.store.capability(admin)).toBeUndefined();
  for (const token of roleTokens)
    expect(f.store.capability(token)).toBeUndefined();
  expect(f.store.requestCounts(f.s.research_id)).toEqual([]);
  expect(f.store.evaluations(f.s.research_id)[0]).toMatchObject({
    status: "unknown",
    finished_at: null,
  });
  expect(f.store.evaluations(f.s.research_id)[0]!.error).toContain(
    "Original error",
  );
  const repaired = f.store.snapshot(f.s.research_id);
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
  expect(f.store.snapshot(f.s.research_id)).toEqual(repaired);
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
  expect(context.notice).toContain(
    "The user has started this previously stopped research again.",
  );
  expect(
    f.store.metadata<SupervisorRun>(supervisorRunKey(f.s.research_id, "normal"))
      ?.exit?.reason,
  ).toBe("normal_exit");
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
        reviewed_commit: candidate,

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
    reviewed_commit: candidate,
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

it("interrupts an orphaned running Worker instead of launching a replacement role", async () => {
  const runRole = vi.fn(async () => {});
  const f = await supervisorFixture({ runRole });
  f.store.mutate(f.s.research_id, "orphan", (m) => {
    m.research.researcher_status = "failed";
    f.store.saveWorker(m, { ...f.w, status: "running" });
  });
  await f.internal.schedule();
  expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
    "interrupted",
  );
  expect(runRole).not.toHaveBeenCalled();
  expect(f.store.messages(f.s.research_id)).toMatchObject([
    { mode: "queue", worker_id: f.w.worker_id },
  ]);
});

it.each(["saved", "normal-stop", "missing", "invalid"] as const)(
  "leaves Git archives and missing output records untouched during recovery (%s)",
  async (archive) => {
    const f = await supervisorFixture();
    await git(f.root, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "code",
    ]);
    const code = await head(f.root);
    const worker = {
      ...workerFixture(f.s, "zzzzzzzzzzzz"),
      worktree_path: f.root,
      experiment_path: join(f.root, "evo-zzzzzzzzzzzz"),
      branch: (await git(f.root, ["symbolic-ref", "--short", "HEAD"])).trim(),
    };
    const directory = join(worker.experiment_path, "run-1");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "execution.log"),
      "Finished output before interruption\n",
    );
    const evaluation: Evaluation = {
      evaluation_id: "recover-run",
      research_id: f.s.research_id,
      worker_id: worker.worker_id,
      run_number: 1,
      output_directory: directory,
      log_path: join(directory, "execution.log"),
      code_commit: code,
      output_commit: null,
      archive_error: null,
      status: "running",
      command: "example",
      created_at: Date.now(),
      finished_at: null,
      pid: null,
      process_start_identity: null,
      exit_code: null,
      metrics: null,
      error: null,
    };
    let saved: string | null = null;
    if (archive === "saved" || archive === "normal-stop") {
      saved = await archiveRunOutputs(
        worker,
        evaluation,
        evaluation.code_commit,
      );
      await git(f.root, ["reset", "--hard", code]);
    } else if (archive === "invalid")
      await git(f.root, ["update-ref", runOutputRef(evaluation), code]);
    f.store.mutate(f.s.research_id, "interrupted_fixture", (m) => {
      m.research.supervisor_instance_id = "archive-interruption";
      m.research.supervisor_pid = 999999999;
      f.store.saveWorker(m, worker);
      f.store.saveEvaluation(m, evaluation);
    });
    vi.spyOn(processes, "waitForRoleProcesses").mockResolvedValue(undefined);
    if (archive === "normal-stop") {
      const closedGuard = {
        spawn: () => {
          throw new Error("Guard already closed");
        },
      } as unknown as ProcessGuard;
      await withCommandGuard(closedGuard, () =>
        finishResearchRun(
          f.store,
          f.s.research_id,
          "archive-interruption",
          "user_stop",
        ),
      );
    } else await reconcileStoppedResearch(f.store, f.s.research_id);
    const recovered = f.store.evaluation(
      f.s.research_id,
      evaluation.evaluation_id,
    );
    expect(recovered).toMatchObject({
      status: "unknown",
      output_commit: null,
      metrics: null,
      exit_code: null,
    });
    expect(await head(f.root)).toBe(code);
    if (saved)
      expect(
        await readAt(f.root, saved, "evo-zzzzzzzzzzzz/run-1/execution.log"),
      ).toBe("Finished output before interruption\n");
  },
);

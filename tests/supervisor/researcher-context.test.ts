import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { reference } from "../../src/pi/context.js";
import { processIdentity } from "../../src/process/identity.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { type Runtime } from "../../src/supervisor/main.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import { researchTask } from "../../src/task/index.js";
import * as util from "../../src/util.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["running", "paused"] as const)(
  "keeps dispatch paused after a Researcher failure in %s until its successor registers",
  async (status) => {
    const drain = deferred<void>();
    const started: RunnerOptions[] = [];
    const f = await supervisorFixture({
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
    f.onCleanup(() => drain.resolve());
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
      last_entry_id: "unfinished",
      branch_hash: "a".repeat(64),
    };
    f.store.mutate(f.s.research_id, "context_fixture", (m) => {
      m.research.researcher_session = source;
      m.research.worker_launches = 3;
      m.research.status = status;
      m.research.pause_reason = status === "paused" ? "user" : null;
      m.research.limits.max_proposals = 5;
    });
    const beforeWorker = f.store.worker(f.s.research_id, f.w.worker_id);
    await f.internal.dispatch("failed-first", "failed", {
      actor,
      error: "provider exhausted retries",
    });
    await f.internal.schedule();
    expect(started).toHaveLength(2);
    const pausedStatus = status === "running" ? "pausing" : "paused";
    const reason = status === "running" ? "researcher_failed" : "user";
    expect(f.supervisor.service.research()).toMatchObject({
      status: pausedStatus,
      pause_reason: reason,
      researcher_status: "failed",
      last_error: {
        source: "researcher",
        message: "provider exhausted retries",
      },
    });
    const noticesBeforeRetry = f.store.messages(f.s.research_id);
    const retry = f.supervisor.service.resume("retry-explicitly");
    expect(f.store.messages(f.s.research_id)).toEqual(noticesBeforeRetry);
    expect(f.supervisor.service.resume("retry-explicitly").duplicate).toBe(
      true,
    );
    expect(() => f.supervisor.service.resume("another-retry-click")).toThrow(
      "already rebuilding",
    );
    expect(f.supervisor.service.research()).toMatchObject({
      status: pausedStatus,
      pause_reason: reason,
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      researcher_session: source,
      worker_launches: 3,
      last_error: {
        source: "researcher",
        message: "provider exhausted retries",
      },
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
      const runtime = f.store.metadata<Runtime>(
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
      f.store.metadata("researcher_context:" + f.s.research_id),
    ).toMatchObject({ kind: "retry", source });
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(
      beforeWorker,
    );
    expect(started[0]!.signal!.aborted).toBe(false);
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
        "must-wait-for-registration",
        freshActor,
      ),
    ).rejects.toMatchObject({ code: "paused" });
    await f.internal.dispatch("successor-ready", "register", {
      actor: freshActor,
      pid: process.pid,
      process_start_identity: await processIdentity(process.pid),
      session_id: "recovered-researcher",
      context_request_id: "retry-explicitly",
    });
    expect(f.supervisor.service.research()).toMatchObject({
      status: "running",
      pause_reason: null,
      researcher_status: "idle",
      last_error: null,
      worker_launches: 3,
      researcher_refresh_count: 0,
    });
    const notice = f.store.messages(f.s.research_id).at(-1)!.text;
    expect(notice).toContain("Continue the research from the supplied summary");
    expect(notice).not.toContain("provider exhausted retries");
    expect(notice).not.toContain("Your conversation is restarting");
    await expect(
      f.internal.dispatch("stale-failure", "failed", {
        actor,
        error: "old runtime",
      }),
    ).rejects.toThrow("stale");
    f.supervisor.stop();
  },
);

it.each(["pausing", "paused"] as const)(
  "keeps failed Researcher retries within the existing budget when Research is %s",
  async (status) => {
    const f = await supervisorFixture();
    f.store.mutate(f.s.research_id, "failed_with_budget", (m) => {
      m.research.status = status;
      m.research.pause_reason = "budget";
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
    expect(() => f.supervisor.service.resume("retry-budget")).toThrow(
      "Increase or remove",
    );
    expect(() => f.supervisor.service.resume("retry-budget", task)).toThrow(
      "Increase or remove",
    );
    expect(f.supervisor.service.research().researcher_status).toBe("failed");
    task.limits.max_proposals = 3;
    const notices = f.store.messages(f.s.research_id);
    f.supervisor.service.resume("retry-budget", task);
    expect(f.store.messages(f.s.research_id)).toEqual(notices);
    expect(f.supervisor.service.research()).toMatchObject({
      status,
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      worker_launches: 2,
      limits: { max_proposals: 3 },
      last_error: {
        source: "researcher",
        message: "provider exhausted retries",
      },
    });
  },
);

it.each(["queued", "executing"] as const)(
  "freezes the failed Researcher's latest final session after its writer and %s final operations drain",
  async (delivery) => {
    const drain = deferred<void>();
    const validationEntered = deferred<void>();
    const releaseValidation = deferred<void>();
    const started: RunnerOptions[] = [];
    const f = await supervisorFixture({
      runRole: async (options) => {
        started.push(options);
        if (started.length === 1) await drain.promise;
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
    f.onCleanup(() => drain.resolve());
    f.onCleanup(() => releaseValidation.resolve());
    await mkdir(f.s.directory, { recursive: true });
    const manager = SessionManager.create(
      f.s.directory,
      join(f.root, "agent", "sessions"),
    );
    manager.appendMessage({
      role: "user",
      content: "Research task",
      timestamp: Date.now(),
    });
    const source = reference(manager);
    await f.internal.launch("researcher");
    const first = started[0]!;
    const actor = {
      role: "researcher" as const,
      token: first.token,
      nonce: first.nonce,
    };
    await f.internal.dispatch("initial-session", "session", {
      actor,
      session: source,
    });
    await f.internal.dispatch("researcher-failed", "failed", {
      actor,
      error: "Model request failed",
    });
    f.supervisor.service.resume("recover-researcher");
    expect(
      f.store.metadata<ResearcherContext>(
        researcherContextKey(f.s.research_id),
      )!.source,
    ).toEqual(source);

    // Cleanup can append native cancellation/tool records after failure was reported.
    manager.appendMessage({
      role: "user",
      content: "Recorded final cleanup outcome",
      timestamp: Date.now(),
    });
    const finalSource = reference(manager);
    let finalSaved: Promise<void> | undefined;
    const internal = f.supervisor as unknown as {
      operations: { pump(): void };
      validateSession(
        capability: typeof actor,
        session: typeof finalSource,
      ): Promise<void>;
    };
    if (delivery === "executing") {
      const validate = internal.validateSession.bind(internal);
      vi.spyOn(internal, "validateSession").mockImplementationOnce(
        async (...args) => {
          validationEntered.resolve();
          await releaseValidation.promise;
          await validate(...args);
        },
      );
      finalSaved = expect(
        f.internal.dispatch("final-session", "session", {
          actor,
          session: finalSource,
        }),
      ).resolves.toEqual({});
      await validationEntered.promise;
    } else {
      f.store.enqueue(
        f.s.research_id,
        "supervisor",
        "session",
        {
          actor,
          session: finalSource,
        },
        "final-session",
      );
    }
    await f.internal.schedule();
    expect(started).toHaveLength(1);
    drain.resolve();
    await vi.waitFor(async () =>
      expect(
        await f.internal.alive(
          f.store.metadata<Runtime>(
            "runtime:" + f.s.research_id + ":researcher",
          )!,
        ),
      ).toBe(false),
    );
    await f.internal.schedule();
    expect(started).toHaveLength(1);
    expect(f.store.getResearch(f.s.research_id).researcher_session).toEqual(
      source,
    );
    releaseValidation.resolve();
    if (delivery === "queued") {
      internal.operations.pump();
      await vi.waitFor(() =>
        expect(f.store.response("final-session")).toMatchObject({
          result: "{}",
          error: null,
          finished_at: expect.any(Number),
        }),
      );
    } else await finalSaved;
    expect(f.store.getResearch(f.s.research_id).researcher_session).toEqual(
      finalSource,
    );
    await f.internal.schedule();
    expect(started).toHaveLength(2);
    expect(
      f.store.metadata(researcherContextKey(f.s.research_id)),
    ).toMatchObject({
      request_id: "recover-researcher",
      kind: "retry",
      source: finalSource,
      resume_dispatch: true,
    });
    await expect(
      f.internal.dispatch("retired-final-session", "session", {
        actor,
        session: source,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(
      f.store.metadata<ResearcherContext>(
        researcherContextKey(f.s.research_id),
      )!.source,
    ).toEqual(finalSource);
  },
);

it("rejects a refresh whose handoff finishes writing after the Researcher has failed", async () => {
  const drain = deferred<void>();
  const writeEntered = deferred<void>();
  const releaseWrite = deferred<void>();
  const started: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      started.push(options);
      await drain.promise;
    },
  });
  f.onCleanup(() => drain.resolve());
  f.onCleanup(() => releaseWrite.resolve());
  await mkdir(f.s.directory, { recursive: true });
  await f.internal.launch("researcher");
  const first = started[0]!;
  const actor = {
    role: "researcher" as const,
    token: first.token,
    nonce: first.nonce,
  };
  const write = util.atomicWrite;
  vi.spyOn(util, "atomicWrite").mockImplementationOnce(async (...args) => {
    await write(...args);
    writeEntered.resolve();
    await releaseWrite.promise;
  });
  const refresh = f.internal.dispatch("late-refresh", "refresh", {
    actor,
    handoff: "# Research handoff",
  });
  const rejected = expect(refresh).rejects.toMatchObject({
    code: "researcher_unavailable",
  });
  await writeEntered.promise;
  await f.internal.dispatch("failed-during-refresh", "failed", {
    actor,
    error: "Provider exhausted retries",
  });
  releaseWrite.resolve();
  await rejected;
  expect(f.supervisor.service.research()).toMatchObject({
    status: "pausing",
    pause_reason: "researcher_failed",
    researcher_status: "failed",
    last_error: { message: "Provider exhausted retries" },
  });
  expect(
    f.store.metadata(researcherContextKey(f.s.research_id)),
  ).toBeUndefined();
  drain.resolve();
  await vi.waitFor(async () =>
    expect(
      await f.internal.alive(
        f.store.metadata<Runtime>(
          "runtime:" + f.s.research_id + ":researcher",
        )!,
      ),
    ).toBe(false),
  );
  await f.internal.schedule();
  expect(started).toHaveLength(1);
  expect(f.supervisor.service.research().researcher_status).toBe("failed");
});

it("refresh freezes the final closed session after cleanup and preserves queued Worker messages", async () => {
  const drain = deferred<void>();
  const started: RunnerOptions[] = [];
  const f = await supervisorFixture({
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
  f.onCleanup(() => drain.resolve());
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
    last_entry_id: "before-tool-result",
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
    last_entry_id: "after-tool-result",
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
        f.store.metadata<Runtime>(
          "runtime:" + f.s.research_id + ":researcher",
        )!,
      ),
    ).toBe(false),
  );
  await f.internal.schedule();
  expect(started).toHaveLength(2);
  expect(
    f.store.metadata("researcher_context:" + f.s.research_id),
  ).toMatchObject({
    request_id: "refresh",
    kind: "refresh",
    source: finalSource,
  });
  expect(f.store.getResearch(f.s.research_id).researcher_session).toEqual(
    finalSource,
  );
  expect(
    f.store.messages(f.s.research_id, true).map((m) => m.message_id),
  ).toContain("queued-result");
  expect(
    f.store.messages(f.s.research_id, true).some((m) => m.kind === "handoff"),
  ).toBe(false);
});

it.each(["refresh", "reload", "retry"] as const)(
  "counts only successfully registered refresh contexts (%s)",
  async (kind) => {
    const started = deferred<RunnerOptions>();
    const f = await supervisorFixture({
      runRole: async (options) => {
        started.resolve(options);
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
      },
    });
    f.store.setMetadata(researcherContextKey(f.s.research_id), {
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
      process_start_identity: await processIdentity(process.pid),
      session_id: "new-session",
      context_request_id: "transition",
    };
    await f.internal.dispatch("ready", "register", args);
    await f.internal.dispatch("ready-again", "register", args);
    expect(
      f.store.db
        .prepare("SELECT key FROM metadata WHERE key GLOB 'model:*'")
        .all(),
    ).toEqual([]);
    expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(
      kind === "refresh" ? 1 : 0,
    );
    f.supervisor.stop();
  },
);

it("retains the source and interruption notice when rebuilding a failed context is retried", async () => {
  const f = await supervisorFixture();
  const source = {
    file_path: "/old/session.jsonl",
    session_id: "old",
    leaf_id: "leaf",
    last_entry_id: "leaf",
    branch_hash: "a".repeat(64),
  };
  f.store.setMetadata(researcherContextKey(f.s.research_id), {
    request_id: "reload",
    kind: "reload",
    source,
    notice: "Previous Pi was interrupted",
  } satisfies ResearcherContext);
  f.store.mutate(f.s.research_id, "summary_failed", (m) => {
    m.research.status = "paused";
    m.research.pause_reason = "researcher_failed";
    m.research.researcher_status = "failed";
    m.research.researcher_session = null;
  });
  f.supervisor.service.resume("retry-summary");
  expect(f.store.metadata(researcherContextKey(f.s.research_id))).toMatchObject(
    {
      kind: "retry",
      source,
      notice: "Previous Pi was interrupted",
    },
  );
  expect(f.store.getResearch(f.s.research_id).researcher_refresh_count).toBe(0);
});

import { resolve } from "node:path";
import { researchTask } from "../../src/task/index.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdir } from "node:fs/promises";
import { processIdentity } from "../../src/process/identity.js";
import { type Runtime } from "../../src/supervisor/main.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "../../src/supervisor/researcher-context.js";
import { supervisorFixture, deferred } from "../support/supervisor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["running", "paused"] as const)(
  "retries a failed Researcher after cleanup while preserving its %s Research state",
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
      m.research.pause_reason = status === "paused" ? "budget" : null;
      if (status === "paused") m.research.limits.max_proposals = 3;
    });
    const beforeWorker = f.store.worker(f.s.research_id, f.w.worker_id);
    await f.internal.dispatch("failed-first", "failed", {
      actor,
      error: "provider exhausted retries",
    });
    await f.internal.schedule();
    expect(started).toHaveLength(2);
    const retry = f.supervisor.service.resume("retry-explicitly");
    const notice = f.store.messages(f.s.research_id).at(-1)!.text;
    expect(notice).toContain("Your conversation is restarting.");
    expect(notice).not.toContain("Research resumed.");
    expect(notice).toContain("provider exhausted retries");
    expect(f.supervisor.service.resume("retry-explicitly").duplicate).toBe(
      true,
    );
    expect(() => f.supervisor.service.resume("another-retry-click")).toThrow(
      "already rebuilding",
    );
    expect(f.supervisor.service.research()).toMatchObject({
      status,
      pause_reason: status === "paused" ? "budget" : null,
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      researcher_session: source,
      worker_launches: 3,
      last_error: null,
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
    if (status === "paused") {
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
          "must-remain-paused",
          freshActor,
        ),
      ).rejects.toMatchObject({ code: "paused" });
      expect(f.supervisor.service.research()).toMatchObject({
        status: "paused",
        pause_reason: "budget",
        worker_launches: 3,
        limits: { max_proposals: 3 },
      });
    }
    await expect(
      f.internal.dispatch("stale-failure", "failed", {
        actor,
        error: "old runtime",
      }),
    ).rejects.toThrow("stale");
    f.supervisor.stop();
  },
);

it.each(["running", "paused"] as const)(
  "keeps failed Researcher retries within the existing budget when Research is %s",
  async (status) => {
    const f = await supervisorFixture();
    f.store.mutate(f.s.research_id, "failed_with_budget", (m) => {
      m.research.status = status;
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
    expect(() => f.supervisor.service.resume("retry-budget", task)).toThrow(
      "Increase or remove",
    );
    expect(f.supervisor.service.research().researcher_status).toBe("failed");
    task.limits.max_proposals = 3;
    f.supervisor.service.resume("retry-budget", task);
    const notice = f.store.messages(f.s.research_id).at(-1)!.text;
    expect(notice).toContain("Research resumed.");
    expect(notice).toContain("Task limits updated.");
    expect(notice).toContain("Your previous conversation ended with an error:");
    expect(notice).not.toContain("Your conversation is restarting.");
    expect(f.supervisor.service.research()).toMatchObject({
      status: "running",
      researcher_status: "refresh_pending",
      researcher_refresh_count: 0,
      worker_launches: 2,
      limits: { max_proposals: 3 },
    });
  },
);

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
  expect(f.store.getResearch(f.s.research_id).researcher_session).toBeNull();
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

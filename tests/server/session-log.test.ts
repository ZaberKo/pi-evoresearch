import { useTestHttps } from "../support/https.js";
import { workerSession } from "../support/worker-session.js";
import { writeSessionFile } from "../support/session-file.js";
import { expect, it, vi } from "vitest";
import { join } from "node:path";
import {
  writeFileSync,
  readFileSync,
  appendFileSync,
  unlinkSync,
} from "node:fs";
import {
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { RemoteSession } from "../../src/runner/process-session.js";
import type { Worker, Review } from "../../src/protocol/index.js";
import { httpFixture as fixture } from "../support/http-server.js";

useTestHttps();

it("serves all retained context on request and reuses the displayed event snapshot for its pages", async () => {
  const f = await fixture();
  const entries = Array.from({ length: 125 }, (_, index) => ({
    type: "message",
    id: String(index),
    parentId: index ? String(index - 1) : null,
    message: { role: "user", content: "Context " + index },
  }));
  const ref = writeSessionFile(join(f.root, "context.jsonl"), entries);
  const { seq } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = ref;
    },
  );
  const get = (path: string) =>
    fetch(f.server.address + path, { headers: f.headers });
  const snapshot = vi.spyOn(f.store, "snapshot");
  try {
    expect((await get("/api/snapshot?as_of=" + seq)).ok).toBe(true);
    f.store.mutate(f.service.researchId, "unrelated", (m) => {
      m.research.researcher_refresh_count++;
    });
    expect((await get("/api/snapshot")).ok).toBe(true);
    const context = "/api/session-log?view=context&as_of=" + seq;
    const page = await (await get(context)).json();
    expect(page.entries).toHaveLength(100);
    expect(page.next_before).toBe(25);
    const full = await (await get(context + "&terminal=1")).json();
    expect(full.entries).toEqual(entries);
    expect(full.next_before).toBeNull();
    const live = await (
      await get("/api/session-log?view=context&terminal=1")
    ).json();
    expect(live.entries).toEqual(entries);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect((await get(context + "&terminal=1&before=25")).status).toBe(400);
  } finally {
    snapshot.mockRestore();
  }
});

it("keeps a tool call and its results together across a history page boundary", async () => {
  const f = await fixture();
  const entries = Array.from({ length: 105 }, (_, index) => ({
    type: "message",
    id: String(index),
    parentId: index ? String(index - 1) : null,
    message:
      index === 4
        ? fauxAssistantMessage([
            { type: "toolCall", id: "tool", name: "bash", arguments: {} },
          ])
        : index === 5
          ? { role: "toolResult", toolCallId: "tool", content: [] }
          : { role: "user", content: "Entry " + index },
  }));
  const ref = writeSessionFile(join(f.root, "tools.jsonl"), entries);
  f.store.mutate(f.service.researchId, "session_updated", (m) => {
    m.research.researcher_session = ref;
  });
  const url = f.server.address + "/api/session-log?view=history";
  const page = await (await fetch(url, { headers: f.headers })).json();
  expect(page.entries.slice(0, 2)).toEqual(entries.slice(4, 6));
  expect(page.next_before).toBe(4);
  const earlier = await (
    await fetch(url + "&before=4", { headers: f.headers })
  ).json();
  expect(earlier.entries).toEqual(entries.slice(0, 4));
  expect(earlier.next_before).toBeNull();
});

it("serves the selected live session's deltas, validates cursors, and stops exposing live updates after stop", async () => {
  const remote = new RemoteSession("worker-epoch", {
    connected: true,
    send() {
      throw new Error("These delta requests must not fetch a session snapshot");
    },
  });
  remote.receive({ type: "session_ready" });
  remote.receive({
    type: "session_event",
    sequence: 1,
    event: { type: "agent_start" },
  });
  const f = await fixture("liveevents", undefined, {
    getRemoteSession: (target) => (target === "worker" ? remote : undefined),
  });
  const read = (query: string) =>
    fetch(f.server.address + "/api/session-live?" + query, {
      headers: f.headers,
    });
  expect(
    await (await read("target=worker&after=0&epoch=worker-epoch")).json(),
  ).toMatchObject({
    live: true,
    epoch: "worker-epoch",
    sequence: 1,
    events: [{ sequence: 1, event: { type: "agent_start" } }],
  });
  expect(
    await (await read("target=worker&after=1&epoch=worker-epoch")).json(),
  ).toMatchObject({ live: true, events: [] });
  for (const query of ["after=-1", "after=0.5", "after=invalid", "as_of=1"]) {
    expect((await read("target=worker&" + query)).status).toBe(400);
  }
  expect(await (await read("target=missing")).json()).toMatchObject({
    live: false,
    events: [],
  });
  f.store.mutate(f.service.researchId, "stopped", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  expect(
    await (await read("target=worker&after=0&epoch=worker-epoch")).json(),
  ).toMatchObject({ live: false, events: [] });
});

it("serves volatile selected-session status without writing state or leaking into history", async () => {
  const manager = SessionManager.inMemory();
  const session = {
    sessionManager: manager,
    model: { provider: "zai", id: "glm", name: "GLM", contextWindow: 100000 },
    thinkingLevel: "max",
    getContextUsage: () => ({
      tokens: 2000,
      contextWindow: 100000,
      percent: 2,
    }),
    isCompacting: true,
  } as unknown as AgentSession;
  const f = await fixture("livestatus", (target) =>
    target === "researcher" ? session : undefined,
  );
  const get = (query = "") =>
    fetch(f.server.address + "/api/session-status" + query, {
      headers: f.headers,
    });
  const seq = f.store.snapshot(f.service.researchId).as_of_seq;
  expect(await (await get()).json()).toMatchObject({
    compacting: true,
    display: {
      model_name: "GLM",
      thinking_level: "max",
      context_usage: { tokens: 2000, contextWindow: 100000, percent: 2 },
      response_speed: null,
    },
  });
  expect(f.store.snapshot(f.service.researchId).as_of_seq).toBe(seq);
  expect(await (await get("?target=missing")).json()).toBeNull();
  expect((await get("?as_of=1")).status).toBe(400);
  f.store.mutate(f.service.researchId, "test_stop", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  expect(await (await get()).json()).toBeNull();
});

it("paginates complete native history and uses Pi compaction semantics for retained context", async () => {
  const f = await fixture();
  const path = join(f.root, "researcher.jsonl");
  const entries = [
    {
      type: "custom",
      id: "system",
      parentId: null,
      customType: "evoresearch.system_prompt",
      data: "BASE SYSTEM",
    },
    ...Array.from({ length: 205 }, (_, i) => ({
      type: "message",
      id: "m" + i,
      parentId: i ? "m" + (i - 1) : "system",
      message: {
        role: "user",
        content: "ENTRY " + i + " " + "x".repeat(6000),
      },
    })),
    {
      type: "compaction",
      id: "compact",
      parentId: "m204",
      firstKeptEntryId: "m204",
      summary: "PROTECTED SUMMARY",
      tokensBefore: 1000,
    },
    {
      type: "model_change",
      id: "model",
      parentId: "compact",
      provider: "saved",
      modelId: "selected-model",
    },
    {
      type: "custom",
      id: "display",
      parentId: "model",
      customType: "evoresearch.session_display",
      data: {
        model: "saved/selected-model",
        model_name: "Selected Model",
        contextWindow: 100000,
      },
    },
  ];
  const saved = writeSessionFile(path, entries);
  const text = readFileSync(path, "utf8");
  const { seq } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = saved;
    },
  );
  appendFileSync(
    path,
    JSON.stringify({
      type: "message",
      id: "future",
      parentId: "display",
      message: { role: "user", content: "FUTURE SECRET" },
    }) + "\n",
  );
  appendFileSync(
    path,
    JSON.stringify({
      type: "model_change",
      id: "future-model",
      parentId: "future",
      provider: "future",
      modelId: "hidden-model",
    }) + "\n",
  );
  const get = async (query = "") =>
    (
      await fetch(f.server.address + "/api/session-log?as_of=" + seq + query, {
        headers: f.headers,
      })
    ).json();
  const page = await get();
  expect(page.total).toBe(209);
  expect(page.model).toBe("saved/selected-model");
  expect(page.display.model_name).toBe("Selected Model");
  expect(page.display.thinking_level).toBe("off");
  expect(page.display.context_usage.percent).toBeNull();
  expect(page.entries).toHaveLength(100);
  expect(page.system_prompt).toBe("BASE SYSTEM");
  expect(await get()).toEqual(page);
  const older = await get("&before=" + page.next_before);
  const first = await get("&before=" + older.next_before);
  expect(older.model).toBe(page.model);
  expect(first.model).toBe(page.model);
  expect(older.display).toEqual(page.display);
  expect(first.display).toEqual(page.display);
  expect(
    [...first.entries, ...older.entries, ...page.entries].map((e) => e.id),
  ).toEqual(entries.map((e) => e.id));
  expect(JSON.stringify(page)).not.toContain("FUTURE SECRET");
  const context = await get("&view=context");
  expect(context.model).toBe(page.model);
  expect(context.display).toEqual(page.display);
  expect(context.entries.map((e: { id: string }) => e.id)).toEqual([
    "compact",
    "m204",
  ]);
  expect(
    (
      await fetch(f.server.address + "/api/session-log?before=-1", {
        headers: f.headers,
      })
    ).status,
  ).toBe(400);
  // Re-reading must observe file changes and reject truncation.
  writeFileSync(path, text.replace("BASE SYSTEM", "EDIT SYSTEM"));
  expect(await get()).toMatchObject({
    error: "The recorded source branch content has changed.",
  });
  writeFileSync(path, "");
  expect(await get()).toMatchObject({
    error: "The recorded session file is empty.",
  });
});

it("reads the selected branch's system prompt even when another branch has newer metadata", async () => {
  const f = await fixture();
  const manager = SessionManager.create(f.root, join(f.root, "sessions"));
  const root = manager.appendMessage({
    role: "user",
    content: "Start",
    timestamp: Date.now(),
  });
  manager.appendCustomEntry("evoresearch.system_prompt", "SELECTED SYSTEM");
  const keep = manager.appendMessage(fauxAssistantMessage("SELECTED REPLY"));
  manager.appendCompaction("SELECTED SUMMARY", keep, 100);
  const saved = reference(manager);
  manager.branch(root);
  manager.appendCustomEntry("evoresearch.system_prompt", "OTHER BRANCH SYSTEM");
  manager.appendMessage(fauxAssistantMessage("OTHER BRANCH REPLY"));
  f.store.mutate(f.service.researchId, "session_updated", (m) => {
    m.research.researcher_session = saved;
  });
  const response = await fetch(
    f.server.address + "/api/session-log?view=context",
    { headers: f.headers },
  );
  expect(response.ok).toBe(true);
  const page = await response.json();
  expect(page.system_prompt).toBe("SELECTED SYSTEM");
  expect(JSON.stringify(page.entries)).toContain("SELECTED SUMMARY");
  expect(JSON.stringify(page.entries)).not.toContain("OTHER BRANCH");
});

it.each([false, true])(
  "opens each review round without later records (reused=%s)",
  async (reuse) => {
    const f = await fixture();
    const worker = {
      worker_id: "worker",
      parent_worker_id: null,
      created_at: 1,
      finished_at: null,
      research_id: f.service.researchId,
      status: "reviewing",
      session: null,
    } as Worker;
    f.store.mutate(f.service.researchId, "worker_changed", (m) =>
      f.store.saveWorker(m, worker),
    );
    let records: unknown[] = [];
    for (const name of ["first", "second"]) {
      const path = join(f.root, (reuse ? "shared" : name) + ".jsonl");
      const entry = {
        type: "message",
        id: name,
        parentId: null,
        message: { role: "user", content: name + " REVIEW" },
      };
      records = reuse ? [...records, entry] : [entry];
      const session = writeSessionFile(path, records);
      f.store.mutate(f.service.researchId, "review_changed", (m) => {
        f.store.saveReview(m, {
          status: "completed",
          finished_at: Date.now(),
          last_error: null,
          review_id: name,
          reviewer_id: "reviewer-test",
          decision: "approved" as const,
          research_id: f.service.researchId,
          worker_id: "worker",
          session,
        } as Review);
      });
    }
    const get = async (target: string, asOf?: number) =>
      fetch(
        f.server.address +
          "/api/session-log?target=" +
          encodeURIComponent(target) +
          (asOf ? "&as_of=" + asOf : ""),
        { headers: f.headers },
      );
    expect(await (await get("review:first")).text()).toContain("first REVIEW");
    expect(await (await get("review:first")).text()).not.toContain(
      "second REVIEW",
    );
    expect(await (await get("reviewer:worker")).text()).toContain(
      "second REVIEW",
    );
    expect((await get("review:second", 2)).status).toBe(404);
    expect((await get("reviewer:other")).status).toBe(404);
    const prior = f.service.research().state_version;
    f.store.mutate(f.service.researchId, "review_started", (m) => {
      f.store.saveReview(m, {
        review_id: "pending",
        research_id: f.service.researchId,
        worker_id: "worker",
        reviewer_id: "new-reviewer",
        status: "running",
        session: null,
        decision: null,
        feedback: "",
        created_at: Date.now(),
        finished_at: null,
        last_error: null,
        reviewed_commit: "a".repeat(40),
      });
    });
    expect((await (await get("reviewer:worker")).json()).entries).toEqual([]);
    expect(await (await get("reviewer:worker", prior)).text()).toContain(
      "second REVIEW",
    );
    expect(await (await get("review:second")).text()).toContain(
      "second REVIEW",
    );
  },
);

it("reads session entries and configuration only as recorded at the requested historical point", async () => {
  const { root, store, service, server, headers } = await fixture();
  const file = join(root, "session.jsonl");
  const ref = writeSessionFile(file, [
    {
      id: "past",
      parentId: null,
      type: "message",
      message: { role: "user", content: "PAST" },
    },
  ]);
  const { seq } = store.mutate(service.researchId, "session_updated", (m) => {
    m.research.researcher_session = ref;
  });
  appendFileSync(
    file,
    JSON.stringify({
      type: "message",
      message: { role: "assistant", content: "FUTURE" },
    }) + "\n",
  );
  store.mutate(service.researchId, "config_changed", (m) => {
    m.research.config.effective.llm.max_concurrent_requests = 99;
  });
  const session = await (
    await fetch(server.address + "/api/session-log?as_of=" + seq, { headers })
  ).text();
  expect(session).toContain("PAST");
  expect(session).not.toContain("FUTURE");
  const historical = await (
    await fetch(server.address + "/api/snapshot?as_of=" + seq, { headers })
  ).json();
  expect(historical.research.config.effective.llm.max_concurrent_requests).toBe(
    4,
  );
  expect(
    (await fetch(server.address + "/api/snapshot?as_of=0", { headers })).status,
  ).toBe(400);
});

it("keeps saved context metadata but clears response speed in replay and stopped views", async () => {
  const f = await fixture();
  const path = join(f.root, "timed-session.jsonl");
  const assistant = fauxAssistantMessage([
    { type: "text", text: "Saved answer" },
  ]);
  assistant.usage.input = 100;
  assistant.usage.output = 50;
  const saved = writeSessionFile(path, [
    {
      type: "model_change",
      id: "model",
      parentId: null,
      provider: assistant.provider,
      modelId: assistant.model,
    },
    {
      type: "custom",
      id: "display",
      parentId: "model",
      customType: "evoresearch.session_display",
      data: {
        model: assistant.provider + "/" + assistant.model,
        model_name: "Saved Model",
        contextWindow: 100000,
      },
    },
    { type: "message", id: "answer", parentId: "display", message: assistant },
  ]);
  const { seq } = f.store.mutate(f.service.researchId, "session_saved", (m) => {
    m.research.researcher_session = saved;
  });
  for (const query of ["", "?as_of=" + seq]) {
    const data = await (
      await fetch(f.server.address + "/api/session-log" + query, {
        headers: f.headers,
      })
    ).json();
    expect(data.display).toMatchObject({
      model_name: "Saved Model",
      context_usage: { tokens: 150 },
    });
    expect(data.display).not.toHaveProperty("response_speed");
  }
  f.store.mutate(f.service.researchId, "stop", (m) => {
    m.research.status = "stopped";
  });
  const stopped = await (
    await fetch(f.server.address + "/api/session-log", { headers: f.headers })
  ).json();
  expect(stopped.display).not.toHaveProperty("response_speed");
});

it("serves only a Worker's own file, before and after its later compact, without needing the parent's file", async () => {
  const f = await fixture();
  const { parent, child } = await workerSession(f.root);
  unlinkSync(parent.getSessionFile()!);
  const worker: Worker = {
    worker_id: "child",
    research_id: f.service.researchId,
    parent_worker_id: "parent",
    parent_commit: f.service.research().baseline.commit,
    description: "Child Worker",
    assignment: {
      file_path: join(f.root, "assignment.md"),
      content: "Worker assignment",
    },
    worktree_path: f.root,
    branch: "evo-child",
    experiment_path: join(f.root, "evo-child"),
    status: "running",
    session: reference(child),
    created_at: Date.now(),
    finished_at: null,
    final_commit: null,
    report: null,
    result: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
  const { seq } = f.store.mutate(
    f.service.researchId,
    "worker_session",
    (m) => {
      f.store.saveWorker(m, worker);
    },
  );
  const read = async (view: string, at?: number) => {
    const response = await fetch(
      f.server.address +
        `/api/session-log?target=child&view=${view}` +
        (at ? `&as_of=${at}` : ""),
      { headers: f.headers },
    );
    expect(response.ok).toBe(true);
    return response.json();
  };
  for (const view of ["history", "context"]) {
    const page = await read(view);
    expect(page.entries[0]).toMatchObject({
      type: "compaction",
      summary: "INITIAL_WORKER_SUMMARY",
    });
    expect(JSON.stringify(page)).toContain("FIRST_WORKER_TASK");
    expect(JSON.stringify(page)).not.toContain("PARENT_RAW");
  }
  child.appendCompaction("LATEST_WORKER_SUMMARY", null, 200);
  child.appendMessage({
    role: "user",
    content: "AFTER_WORKER_COMPACT",
    timestamp: Date.now(),
  });
  f.store.mutate(f.service.researchId, "worker_session", (m) => {
    f.store.saveWorker(m, { ...worker, session: reference(child) });
  });
  const history = await read("history");
  expect(JSON.stringify(history)).toContain("INITIAL_WORKER_SUMMARY");
  expect(JSON.stringify(history)).toContain("FIRST_WORKER_TASK");
  expect(JSON.stringify(history)).toContain("LATEST_WORKER_SUMMARY");
  expect(JSON.stringify(history)).not.toContain("PARENT_RAW");
  const context = await read("context");
  expect(context.entries.map((entry: { type: string }) => entry.type)).toEqual([
    "compaction",
    "message",
  ]);
  expect(JSON.stringify(context)).toContain("LATEST_WORKER_SUMMARY");
  expect(JSON.stringify(context)).toContain("AFTER_WORKER_COMPACT");
  expect(JSON.stringify(context)).not.toContain("INITIAL_WORKER_SUMMARY");
  expect(JSON.stringify(context)).not.toContain("FIRST_WORKER_TASK");
  expect(JSON.stringify(await read("context", seq))).toContain(
    "INITIAL_WORKER_SUMMARY",
  );
  expect(JSON.stringify(await read("context", seq))).not.toContain(
    "LATEST_WORKER_SUMMARY",
  );
});

import { useTestHttps } from "../support/https.js";
import { reference } from "../../src/pi/session-records.js";
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { emptyUsage, usageScopeType } from "../../src/pi/usage.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import { httpFixture as fixture } from "../support/http-server.js";
import { PopulationSnapshots } from "../../src/domain/population.js";
import type { SnapshotReadResponse } from "../../src/protocol/index.js";

useTestHttps();

afterEach(() => vi.useRealTimers());

it("shares overlapping live usage reads only for the same event version", async () => {
  const { store, service, server, headers } = await fixture();
  const read = async () => {
    const response = await fetch(server.address + "/api/snapshot", { headers });
    expect(response.ok).toBe(true);
    return (await response.json()).usage.total_tokens;
  };
  const snapshots = vi.spyOn(store, "snapshot");
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const usage = vi
    .spyOn(ResearchUsageReader.prototype, "read")
    .mockImplementationOnce(async () => {
      await barrier;
      return { ...emptyUsage(), input: 5, total_tokens: 5 };
    });
  const first = Promise.all([read(), read()]);
  try {
    await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2));
    expect(usage).toHaveBeenCalledTimes(1);
    store.mutate(service.researchId, "session_updated", (m) => {
      m.research.researcher_refresh_count++;
    });
    const newer = read();
    await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(3));
    release();
    expect(await newer).toBe(0);
    expect(usage).toHaveBeenCalledTimes(2);
    expect(await first).toEqual([5, 5]);
    await read();
    expect(usage).toHaveBeenCalledTimes(3);
  } finally {
    release();
    usage.mockRestore();
    snapshots.mockRestore();
    await first;
  }
});

it("restores total tokens across Researcher refresh sessions without counting experiment logs", async () => {
  const f = await fixture();
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  const positions: number[] = [];
  const sessions: SessionManager[] = [];
  for (let i = 0; i < 2; i++) {
    vi.setSystemTime(start + (i + 1) * 1000);
    const manager = SessionManager.create(f.root, join(f.root, "sessions"));
    sessions.push(manager);
    manager.appendCustomEntry(usageScopeType, {
      session_id: manager.getSessionId(),
    });
    manager.appendMessage({
      ...fauxAssistantMessage("Reply"),
      usage: {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 0,
        totalTokens: 35,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    positions.push(
      f.store.mutate(f.service.researchId, "session_updated", (m) => {
        m.research.researcher_session = reference(manager);
      }).seq,
    );
  }
  const read = async (suffix = "") =>
    (
      await fetch(f.server.address + "/api/snapshot" + suffix, {
        headers: f.headers,
      })
    ).json();
  expect((await read()).usage).toMatchObject({
    total_tokens: 70,
    cache_hit_rate: 2 / 3,
    incomplete: false,
  });
  expect((await read("?as_of=1")).usage).toMatchObject({
    total_tokens: 0,
    incomplete: false,
  });
  expect((await read("?as_of=" + positions[0])).usage.total_tokens).toBe(35);
  expect((await read("?as_of=" + positions[1])).usage.total_tokens).toBe(70);
  const snapshots = new PopulationSnapshots();
  const fetchSnapshot = async (path: string): Promise<SnapshotReadResponse> => {
    const response = await fetch(f.server.address + path, {
      headers: f.headers,
    });
    return response.json();
  };
  const researchId = f.service.researchId;
  const previous = await snapshots.read(researchId, fetchSnapshot);
  vi.setSystemTime(start + 3000);
  sessions[1]!.appendUsage("summary", "faux", "test", {
    input: 3,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 5,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  expect((await read()).usage.total_tokens).toBe(75);
  expect(await read("?if_seq=" + previous.as_of_seq)).toMatchObject({
    unchanged: true,
    as_of_seq: previous.as_of_seq,
    usage: { total_tokens: 75 },
  });
  const current = await snapshots.read(researchId, fetchSnapshot, { previous });
  expect(current.workers).toBe(previous.workers);
  expect(current.usage?.total_tokens).toBe(75);
  expect((await read("?as_of=" + positions[1])).usage.total_tokens).toBe(70);
  f.store.mutate(f.service.researchId, "research_stopped", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  expect((await read()).usage.total_tokens).toBe(75);
  const stopped = await snapshots.read(researchId, fetchSnapshot, {
    previous: current,
  });
  expect(stopped.research.status).toBe("stopped");
  expect(stopped.as_of_seq).toBeGreaterThan(current.as_of_seq);
  expect(await read("?as_of=1&if_seq=1")).toHaveProperty("research");
});

it("uses event identity rather than clock time across session updates and replacements", async () => {
  const f = await fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  vi.setSystemTime(now);
  const create = () => {
    const session = SessionManager.create(f.root, join(f.root, "sessions"));
    session.appendCustomEntry(usageScopeType, {
      session_id: session.getSessionId(),
    });
    return session;
  };
  const reply = (session: SessionManager) =>
    session.appendMessage({
      ...fauxAssistantMessage("Reply"),
      usage: {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 0,
        totalTokens: 35,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  const publish = (session: SessionManager) =>
    f.store.mutate(f.service.researchId, "session_updated", (m) => {
      m.research.researcher_session = reference(session);
    }).seq;
  const read = async (seq: number) =>
    (
      await (
        await fetch(f.server.address + "/api/snapshot?as_of=" + seq, {
          headers: f.headers,
        })
      ).json()
    ).usage;
  const first = create();
  reply(first);
  const initial = publish(first);
  expect(await read(initial)).toMatchObject({
    total_tokens: 35,
    incomplete: false,
  });
  reply(first);
  const updated = publish(first);
  const next = create();
  reply(next);
  const replaced = publish(next);
  // Appends after a role session has been superseded cannot change its published
  // historical subtotal, even with the same or an earlier timestamp.
  vi.setSystemTime(now - 1000);
  reply(first);
  reply(next);
  expect(await read(initial)).toMatchObject({
    total_tokens: 35,
    incomplete: false,
  });
  expect(await read(updated)).toMatchObject({
    total_tokens: 70,
    incomplete: false,
  });
  expect(await read(replaced)).toMatchObject({
    total_tokens: 105,
    incomplete: false,
  });
  expect(await read(1)).toMatchObject({ total_tokens: 0, incomplete: false });
});

it("counts diagnostic attempts at their published event without replacing usable context", async () => {
  const f = await fixture();
  const manager = SessionManager.create(f.root, join(f.root, "sessions"));
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  manager.appendMessage({
    ...fauxAssistantMessage("Initialization failed"),
    usage: {
      input: 10,
      output: 5,
      cacheRead: 20,
      cacheWrite: 0,
      totalTokens: 35,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const seq = f.store.mutate(f.service.researchId, "session_updated", (m) => {
    f.store.registerSessionFile(f.service.researchId, reference(manager));
    m.usage_session = reference(manager);
  }).seq;
  const historical = f.store.researchSessionReferences(
    f.service.researchId,
    seq,
  );
  expect(seq).toBeGreaterThan(1);
  expect(historical).toEqual([reference(manager)]);
  expect(
    f.store.getResearch(f.service.researchId).researcher_session,
  ).toBeNull();
  // Later writes, even with the same timestamp, cannot alter the fixed subtotal.
  manager.appendUsage("research_summary", "faux", "test", {
    input: 3,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 5,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  const response = await fetch(
    f.server.address + "/api/snapshot?as_of=" + seq,
    {
      headers: f.headers,
    },
  );
  expect((await response.json()).usage).toMatchObject({
    total_tokens: 35,
    incomplete: false,
  });
  // Before and after later diagnostics, earlier fixed history keeps its scope.
  const earlier = await fetch(f.server.address + "/api/snapshot?as_of=1", {
    headers: f.headers,
  });
  expect((await earlier.json()).usage).toMatchObject({
    total_tokens: 0,
    incomplete: false,
  });
  const live = await fetch(f.server.address + "/api/snapshot", {
    headers: f.headers,
  });
  expect((await live.json()).usage.total_tokens).toBe(40);
  const failed = f.store.mutate(
    f.service.researchId,
    "researcher_failed",
    (m) => {
      m.research.researcher_status = "failed";
    },
  ).seq;
  const subsequent = await fetch(
    f.server.address + "/api/snapshot?as_of=" + failed,
    {
      headers: f.headers,
    },
  );
  expect((await subsequent.json()).usage).toMatchObject({
    total_tokens: 35,
    incomplete: false,
  });
});

it("does not cache reference changes from rolled-back mutation batches", async () => {
  const f = await fixture();
  const manager = SessionManager.create(f.root, join(f.root, "sessions"));
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  manager.appendMessage(fauxAssistantMessage("Reply"));
  expect(f.store.researchSessionReferences(f.service.researchId, 1)).toEqual(
    [],
  );
  expect(() =>
    f.store.batch((mutate) => {
      const { seq } = mutate(f.service.researchId, "session_updated", (m) => {
        m.research.researcher_session = reference(manager);
      });
      expect(
        f.store.researchSessionReferences(f.service.researchId, seq),
      ).toHaveLength(1);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  const { seq } = f.store.mutate(
    f.service.researchId,
    "research_paused",
    (m) => {
      m.research.status = "paused";
    },
  );
  expect(f.store.researchSessionReferences(f.service.researchId, seq)).toEqual(
    [],
  );
});

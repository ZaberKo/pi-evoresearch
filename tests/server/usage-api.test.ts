import { reference } from "../../src/pi/session-records.js";
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { usageScopeType } from "../../src/pi/usage.js";
import { httpFixture as fixture } from "../support/http-server.js";

afterEach(() => vi.useRealTimers());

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
  expect((await read("?as_of=" + positions[1])).usage.total_tokens).toBe(70);
  f.store.mutate(f.service.researchId, "research_stopped", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  expect((await read()).usage.total_tokens).toBe(75);
});

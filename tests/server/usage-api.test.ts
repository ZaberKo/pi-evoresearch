import { expect, it } from "vitest";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { usageScopeType } from "../../src/pi/usage.js";
import { httpFixture as fixture } from "../support/http-server.js";

it("restores total tokens across Researcher refresh sessions without counting experiment logs", async () => {
  const f = await fixture();
  for (let i = 0; i < 2; i++) {
    const manager = SessionManager.create(f.root, join(f.root, "sessions"));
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
    f.store.mutate(f.service.researchId, "session_updated", (m) => {
      f.store.watermark(
        f.service.researchId,
        "researcher",
        m.research.state_version + 1,
        manager.getSessionFile()!,
        0,
      );
    });
  }
  f.store.mutate(f.service.researchId, "evaluation_changed", (m) => {
    f.store.watermark(
      f.service.researchId,
      "log:eval",
      m.research.state_version + 1,
      join(f.root, "execution.log"),
      0,
    );
  });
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
  expect((await read("?as_of=1")).usage).toBeNull();
  f.store.mutate(f.service.researchId, "research_stopped", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  expect((await read()).usage.total_tokens).toBe(70);
});

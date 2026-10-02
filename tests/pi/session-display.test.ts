import { expect, it } from "vitest";
import {
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  observeSessionResponse,
  recordSessionDisplay,
  recordedSessionContext,
  sessionDisplay,
} from "../../src/pi/session-display.js";

function fixture() {
  const manager = SessionManager.inMemory();
  manager.appendModelChange("zai", "glm-5.3");
  manager.appendThinkingLevelChange("max");
  const session = {
    sessionManager: manager,
    model: {
      provider: "zai",
      id: "glm-5.3",
      name: "GLM-5.3",
      contextWindow: 1000000,
    },
    thinkingLevel: "max",
    getContextUsage: () => {
      throw new Error("UI must not use estimated context");
    },
  } as unknown as AgentSession;
  recordSessionDisplay(manager, session);
  return { manager, session };
}
const assistant = (tokens = 12000) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text: "A response" }],
  provider: "zai",
  model: "glm-5.3",
  api: "openai-completions" as const,
  stopReason: "stop" as const,
  timestamp: 1,
  usage: {
    input: tokens - 1000,
    output: 1000,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
it("uses native API usage, holds it across new messages, and respects branches", () => {
  const { manager, session } = fixture();
  manager.appendMessage(assistant());
  const leaf = manager.getLeafId();
  manager.appendMessage({
    role: "user",
    content: "x".repeat(100000),
    timestamp: 2,
  });
  expect(sessionDisplay(session).context_usage?.tokens).toBe(12000);
  recordSessionDisplay(manager, session);
  expect(manager.getBranch().filter((e) => e.type === "custom")).toHaveLength(
    1,
  );
  expect(
    JSON.stringify(manager.getBranch().filter((e) => e.type === "custom")),
  ).not.toContain("12000");
  manager.appendMessage(assistant(14000));
  expect(
    recordedSessionContext(manager.getEntries(), leaf)?.context_usage?.tokens,
  ).toBe(12000);
  expect(sessionDisplay(session).context_usage?.tokens).toBe(14000);
  expect(recordedSessionContext(manager.getEntries(), null)).toBeNull();
  expect(recordedSessionContext(manager.getEntries())?.thinking_level).toBe(
    "max",
  );
});
it("invalidates usage after compaction until the next valid API result", () => {
  const { manager, session } = fixture();
  const kept = manager.appendMessage({
    role: "user",
    content: "Question",
    timestamp: 0,
  });
  manager.appendMessage(assistant());
  manager.appendCompaction("Summary", kept, 12000);
  expect(sessionDisplay(session).context_usage?.tokens).toBeNull();
  manager.appendMessage({ ...assistant(), stopReason: "error" });
  expect(sessionDisplay(session).context_usage?.tokens).toBeNull();
  manager.appendMessage(assistant(2000));
  expect(sessionDisplay(session).context_usage?.tokens).toBe(2000);
});
it("keeps response speed only in memory and clears it across branch/context changes", () => {
  const { manager, session } = fixture();
  const message = assistant();
  const send = (type: string, now: number) =>
    observeSessionResponse(
      session,
      { type, message } as AgentSessionEvent,
      now,
    );
  send("message_start", 1000);
  send("message_update", 1500);
  expect(sessionDisplay(session, 2000).response_speed).toMatchObject({
    estimated: true,
    streaming: true,
  });
  send("message_end", 3000); // Pi emits this BEFORE persisting the message.
  manager.appendMessage(message);
  recordSessionDisplay(manager, session);
  const restored = recordedSessionContext(manager.getEntries());
  expect(restored).not.toHaveProperty("response_speed");
  expect(sessionDisplay(session).response_speed).toEqual({
    tokens_per_second: 500,
    estimated: false,
    streaming: false,
  });
  expect(manager.buildSessionContext().messages).toHaveLength(1);
  expect(
    manager.getBranch().filter((entry) => entry.type === "custom"),
  ).toHaveLength(1);
  const resumed = { ...session, sessionManager: manager } as AgentSession;
  expect(sessionDisplay(resumed).response_speed).toBeNull();
  const count = manager.getEntries().length;
  recordSessionDisplay(manager, session);
  expect(manager.getEntries()).toHaveLength(count);
  manager.appendMessage({ ...assistant(), stopReason: "error" });
  expect(sessionDisplay(session).response_speed).toBeNull();
  expect(sessionDisplay(session).context_usage?.tokens).toBe(12000);
  send("message_start", 4000);
  expect(sessionDisplay(session, 4500).response_speed).toBeNull();
  send("message_end", 5000);
  manager.appendMessage(message);
  expect(sessionDisplay(session).response_speed?.tokens_per_second).toBe(1000);
  manager.appendCompaction("Summary", manager.getLeafId()!, 12000);
  expect(sessionDisplay(session).response_speed).toBeNull();
});

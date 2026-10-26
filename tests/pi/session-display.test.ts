import { expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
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
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories("evo-display-");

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
    getContextUsage: () =>
      recordedSessionContext(manager.getEntries())?.context_usage,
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
it("keeps recorded API usage stable across later messages and branches", () => {
  const { manager, session } = fixture();
  manager.appendMessage(assistant());
  const leaf = manager.getLeafId();
  manager.appendMessage({
    role: "user",
    content: "x".repeat(100000),
    timestamp: 2,
  });
  expect(
    recordedSessionContext(manager.getEntries())?.context_usage?.tokens,
  ).toBe(12000);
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
  expect(
    recordedSessionContext(manager.getEntries())?.context_usage?.tokens,
  ).toBe(14000);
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

it("uses a virtual router's physical model for context limits and completed response speed", () => {
  const manager = SessionManager.inMemory();
  manager.appendModelChange("router", "auto");
  manager.appendThinkingLevelChange("max");
  const virtual = {
    provider: "router",
    id: "auto",
    name: "Automatic",
    contextWindow: 100000,
  };
  const physical = {
    provider: "physical",
    id: "small",
    name: "Small",
    contextWindow: 32000,
  };
  const session = {
    sessionManager: manager,
    model: virtual,
    thinkingLevel: "max",
    getContextUsage: () =>
      recordedSessionContext(manager.getEntries())?.context_usage,
  } as unknown as AgentSession;
  recordSessionDisplay(manager, session);
  expect(recordedSessionContext(manager.getEntries())).toMatchObject({
    model: "router/auto",
    model_name: "Automatic",
    context_usage: { tokens: null, contextWindow: 100000 },
  });
  const message = {
    ...assistant(10000),
    provider: "physical",
    model: "small",
    thinkingLevel: "high" as const,
  };
  observeSessionResponse(
    session,
    { type: "message_start", message } as AgentSessionEvent,
    1000,
  );
  observeSessionResponse(
    session,
    { type: "message_end", message } as AgentSessionEvent,
    2000,
  );
  manager.appendMessage(message);
  // Pi keeps the selected virtual model while exposing the actual response
  // through its public routedModel getter. This fixture reproduces that contract.
  Object.assign(session, {
    routedModel: { model: physical, thinkingLevel: "high" },
  });
  recordSessionDisplay(manager, session);
  const leaf = manager.getLeafId();
  expect(recordedSessionContext(manager.getEntries())).toMatchObject({
    model: "physical/small",
    model_name: "Small",
    thinking_level: "high",
    context_usage: { tokens: 10000, contextWindow: 32000, percent: 31.25 },
  });
  expect(sessionDisplay(session)).toMatchObject({
    model: "physical/small",
    model_name: "Small",
    thinking_level: "high",
    context_usage: { tokens: 10000, contextWindow: 32000 },
    response_speed: {
      tokens_per_second: 1000,
      estimated: false,
      streaming: false,
    },
  });
  expect(session.model).toBe(virtual);
  const count = manager.getEntries().length;
  recordSessionDisplay(manager, session);
  expect(manager.getEntries()).toHaveLength(count);

  manager.appendModelChange("router", "other");
  Object.assign(session, { model: { ...virtual, id: "other", name: "Other" } });
  recordSessionDisplay(manager, session);
  expect(sessionDisplay(session)).toMatchObject({
    model: "router/other",
    model_name: "Other",
    context_usage: { tokens: null, contextWindow: 100000 },
    response_speed: null,
  });
  expect(recordedSessionContext(manager.getEntries(), leaf)).toMatchObject({
    model: "physical/small",
    model_name: "Small",
    context_usage: { tokens: 10000, contextWindow: 32000 },
  });
});

it("displays a real AgentSession routed through the public virtual-model API", async () => {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "physical",
    models: [
      { id: "small", name: "Small", contextWindow: 32000, maxTokens: 2048 },
    ],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([fauxAssistantMessage("The routed response")]);
  const provider = createProvider({
    id: "physical",
    name: "Local test provider",
    models: fake.models,
    auth: {
      apiKey: {
        name: "Local fixture",
        resolve: async () => ({
          auth: { apiKey: "faux-local-only" },
          source: "fixture",
        }),
      },
    },
    api: {
      stream: fake.provider.stream,
      streamSimple: fake.provider.streamSimple,
    },
  });
  const runtime = await createContextRuntime(agentDir, provider);
  const physical = runtime.getModel("physical", "small")!;
  runtime.registerVirtualModel({
    provider: "router",
    id: "auto",
    name: "Automatic",
    contextWindow: 100000,
    maxTokens: 2048,
    route: () => ({ model: physical, thinkingLevel: "off" }),
  });
  await runtime.refresh({ allowNetwork: false });
  const config = structuredClone(contextConfig);
  config.roles.researcher.model = "router/auto";
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    modelRuntime: runtime,
    initialPrompt: "Reply once.",
  });
  const unsubscribe = handle.session.subscribe((event) =>
    observeSessionResponse(handle.session, event),
  );
  try {
    recordSessionDisplay(handle.manager, handle.session);
    await handle.session.prompt(handle.initialPrompt);
    recordSessionDisplay(handle.manager, handle.session);
    const message = handle.session.messages.findLast(
      (entry) => entry.role === "assistant",
    );
    expect(message?.role).toBe("assistant");
    if (message?.role !== "assistant") throw new Error("Missing response");
    expect(message.stopReason).toBe("stop");
    expect(handle.session.model?.id).toBe("auto");
    expect(handle.session.routedModel?.model.id).toBe("small");
    const expected = {
      model: "physical/small",
      model_name: "Small",
      context_usage: {
        tokens: calculateContextTokens(message.usage),
        contextWindow: 32000,
      },
    };
    expect(recordedSessionContext(handle.manager.getEntries())).toMatchObject(
      expected,
    );
    expect(sessionDisplay(handle.session)).toMatchObject(expected);
    expect(
      sessionDisplay(handle.session).response_speed?.tokens_per_second,
    ).toBeGreaterThan(0);
    handle.manager.appendMessage({
      role: "user",
      content: "Pending input ".repeat(1000),
      timestamp: Date.now(),
    });
    handle.session.refreshContext();
    const nativeUsage = handle.session.getContextUsage();
    expect(sessionDisplay(handle.session).context_usage).toEqual(nativeUsage);
    expect(nativeUsage!.tokens).toBeGreaterThan(expected.context_usage.tokens);
    expect(
      recordedSessionContext(handle.manager.getEntries())?.context_usage
        ?.tokens,
    ).toBe(expected.context_usage.tokens);
  } finally {
    unsubscribe();
    await handle.dispose();
  }
});

it("lets an explicit thinking setting supersede a previous routed response", () => {
  const { manager, session } = fixture();
  manager.appendMessage({ ...assistant(), thinkingLevel: "high" });
  Object.assign(session, {
    routedModel: { model: session.model, thinkingLevel: "high" },
  });
  const replyLeaf = manager.getLeafId();
  manager.appendThinkingLevelChange("low");
  Object.assign(session, { thinkingLevel: "low" });
  expect(
    recordedSessionContext(manager.getEntries(), replyLeaf)?.thinking_level,
  ).toBe("high");
  expect(recordedSessionContext(manager.getEntries())?.thinking_level).toBe(
    "low",
  );
  expect(sessionDisplay(session).thinking_level).toBe("low");
});

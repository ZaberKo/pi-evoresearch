import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createResearchSession,
  type ResearchSession,
} from "../support/research-session.js";
import { DEFAULT_CONFIG } from "../../src/config/index.js";
import { ModelControl } from "../../src/pi/model-control.js";
import { reference } from "../../src/pi/context.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const apiError = () =>
  fauxAssistantMessage("partial reply", {
    stopReason: "error",
    errorMessage: "429 rate limit exceeded",
  });
async function setup() {
  const root = mkdtempSync(join(tmpdir(), "evoresearch-model-control-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      compaction: { enabled: false },
    }),
  );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const owner = new AbortController();
  const state = { paused: false, failures: 0, operation: "", tools: 0 };
  const errors: unknown[] = [];
  const wait = async (signal = owner.signal) => {
    while (state.paused) await delay(5, undefined, { signal });
    signal.throwIfAborted();
  };
  const control = new ModelControl({
    signal: owner.signal,
    waitBeforeRequest: wait,
    isRequestFailure: () => true,
    recover: async (_message, operation, signal) => {
      state.failures++;
      state.operation = operation;
      state.paused = true;
      await wait(signal);
    },
    onError: (error) => {
      if (!owner.signal.aborted) errors.push(error);
    },
  });
  const options = {
    role: "worker" as const,
    cwd: root,
    configRoot: root,
    agentDir,
    modelRuntime: runtime,
    modelControl: control,
    signal: owner.signal,
    config: {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        worker: { model: "faux/test", thinkingLevel: "off" },
      },
    },
    initialPrompt: "Original task",
    customTools: [
      {
        name: "measure",
        label: "Measure",
        description: "Measure once",
        parameters: Type.Object({}),
        async execute() {
          state.tools++;
          return {
            content: [{ type: "text" as const, text: "measurement complete" }],
            details: {},
          };
        },
      },
    ],
  };
  return { root, fake, owner, state, errors, options };
}

it.each([false, true])(
  "retries the original model step without a Continue, including queued input: %s",
  async (queued) => {
    const f = await setup();
    let handle!: ResearchSession;
    f.fake.setResponses([
      fauxAssistantMessage(fauxToolCall("measure", {}), {
        stopReason: "toolUse",
      }),
      apiError(),
      () => {
        if (queued) void handle.session.followUp("Already accepted input");
        return apiError();
      },
      apiError(),
      fauxAssistantMessage("Used the saved measurement"),
      ...(queued ? [fauxAssistantMessage("Answered queued input")] : []),
    ]);
    handle = await createResearchSession(f.options);
    try {
      const running = handle.promptWhenReady("Original task");
      await expect.poll(() => f.state.failures).toBe(1);
      expect(f.fake.state.callCount).toBe(3);
      expect(f.state.tools).toBe(1);
      f.state.paused = false;
      await running;
      expect(f.fake.state.callCount).toBe(queued ? 6 : 5);
      expect(f.state.tools).toBe(1);
      if (queued) {
        expect(handle.session.messages.slice(-3)).toMatchObject([
          {
            role: "assistant",
            content: [{ text: "Used the saved measurement" }],
          },
          { role: "user", content: [{ text: "Already accepted input" }] },
          { role: "assistant", content: [{ text: "Answered queued input" }] },
        ]);
      }
      const entries = handle.manager.getEntries();
      expect(
        entries.filter(
          (e) => e.type === "message" && e.message.role === "user",
        ),
      ).toHaveLength(queued ? 2 : 1);
      expect(
        entries.filter(
          (e) =>
            e.type === "message" &&
            e.message.role === "assistant" &&
            e.message.stopReason === "error",
        ),
      ).toHaveLength(3);
      expect(
        entries.filter(
          (e) => e.type === "compaction" || e.type === "custom_message",
        ),
      ).toHaveLength(0);
      expect(
        handle.session.messages.filter(
          (m) => m.role === "assistant" && m.stopReason === "error",
        ),
      ).toHaveLength(0);
      expect(f.errors).toEqual([]);
    } finally {
      f.state.paused = false;
      f.owner.abort();
      await handle.abort();
      await handle.dispose();
    }
  },
);

it("allows stop to cancel a suspended native run even without a boundary signal", async () => {
  const f = await setup();
  f.fake.setResponses([apiError(), apiError()]);
  const handle = await createResearchSession(f.options);
  const running = handle.promptWhenReady("Original task");
  try {
    await expect.poll(() => f.state.failures).toBe(1);
    f.owner.abort();
    await handle.abort();
    await Promise.allSettled([running]);
    expect(f.fake.state.callCount).toBe(2);
  } finally {
    f.state.paused = false;
    await handle.dispose();
  }
});

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s keeps initialization in place when its summary needs API recovery",
  async (role) => {
    const f = await setup();
    const parent = SessionManager.create(f.root, join(f.root, "parent"));
    parent.appendMessage({
      role: "user",
      content: "Parent task",
      timestamp: Date.now(),
    });
    parent.appendMessage(fauxAssistantMessage("Parent findings"));
    f.fake.setResponses([
      apiError(),
      apiError(),
      fauxAssistantMessage("Inherited findings"),
    ]);
    const initializing = createResearchSession({
      ...f.options,
      role,
      config: {
        ...f.options.config,
        roles: {
          ...f.options.config.roles,
          [role]: { model: "faux/test", thinkingLevel: "off" },
        },
      },
      ...(role === "worker"
        ? { parentRef: reference(parent) }
        : role === "reviewer"
          ? { researcherSessionSnapshot: reference(parent) }
          : { refreshSource: reference(parent) }),
    });
    let handle: ResearchSession | undefined;
    try {
      await expect.poll(() => f.state.failures).toBe(1);
      expect(f.state.operation).toBe("summary");
      expect(f.fake.state.callCount).toBe(2);
      f.state.paused = false;
      handle = await initializing;
      expect(f.fake.state.callCount).toBe(3);
      expect(
        JSON.stringify(
          role === "reviewer" ? handle.initialPrompt : handle.session.messages,
        ),
      ).toContain("Inherited findings");
      expect(
        handle.manager.getEntries().filter((entry) => entry.type === "usage"),
      ).toHaveLength(3);
      expect(
        handle.manager
          .getEntries()
          .filter((entry) => entry.type === "compaction")
          .every((entry) => !entry.usage),
      ).toBe(true);
      expect(f.errors).toEqual([]);
    } finally {
      f.state.paused = false;
      f.owner.abort();
      await handle?.dispose();
    }
  },
);

it("does not add an input when a healthy run pauses before its next request", async () => {
  const f = await setup();
  f.fake.setResponses([
    fauxAssistantMessage(fauxToolCall("measure", {}), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Done"),
  ]);
  const measure = f.options.customTools[0]!;
  const execute = measure.execute;
  measure.execute = async () => {
    f.state.paused = true;
    return execute();
  };
  const handle = await createResearchSession(f.options);
  try {
    const running = handle.promptWhenReady("Original task");
    await expect.poll(() => f.state.tools).toBe(1);
    expect(f.fake.state.callCount).toBe(1);
    expect(
      handle.manager
        .getEntries()
        .some((e) => e.type === "message" && e.message.role === "toolResult"),
    ).toBe(true);
    f.state.paused = false;
    await running;
    expect(f.fake.state.callCount).toBe(2);
    expect(
      handle.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    expect(f.state.failures).toBe(0);
  } finally {
    f.state.paused = false;
    f.owner.abort();
    await handle.dispose();
  }
});

it("cancels an API-suspended refresh without requiring the owning Agent to stop", async () => {
  const f = await setup();
  f.fake.setResponses([
    fauxAssistantMessage("Initial findings"),
    apiError(),
    apiError(),
  ]);
  const handle = await createResearchSession({
    ...f.options,
    role: "researcher",
    config: {
      ...f.options.config,
      roles: {
        ...f.options.config.roles,
        researcher: { model: "faux/test", thinkingLevel: "off" },
      },
    },
  });
  try {
    await handle.promptWhenReady("Original task");
    const refresh = handle.refreshWhenIdle();
    const outcome = refresh.then(
      () => "completed",
      () => "cancelled",
    );
    await expect.poll(() => f.state.failures).toBe(1);
    await handle.abort();
    expect(await outcome).toBe("cancelled");
    expect(f.owner.signal.aborted).toBe(false);
    expect(f.fake.state.callCount).toBe(3);
  } finally {
    f.state.paused = false;
    f.owner.abort();
    await handle.dispose();
  }
});

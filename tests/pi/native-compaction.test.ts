import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { createResearchSession } from "../support/research-session.js";
import { DEFAULT_CONFIG } from "../../src/config/index.js";
import { ModelControl } from "../../src/pi/model-control.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

async function setup(role: "worker" | "reviewer") {
  const root = mkdtempSync(join(tmpdir(), "evo-native-summary-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      compaction: {
        enabled: true,
        reserveTokens: 1000,
        keepRecentTokens: 100,
      },
    }),
  );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  const apiError = () =>
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "429 rate limit exceeded",
    });
  fake.setResponses([
    fauxAssistantMessage(
      "Earlier findings: " + "measured results ".repeat(150),
    ),
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "maximum context length exceeded",
    }),
    apiError(),
    apiError(),
    fauxAssistantMessage("Native summary sentinel"),
    fauxAssistantMessage("Continued original task"),
  ]);
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const owner = new AbortController();
  const state = { paused: false, failures: 0, operation: "" };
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
  const handle = await createResearchSession({
    role,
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
        [role]: { model: "faux/test", thinkingLevel: "off" },
      },
    },
    initialPrompt: "Original task",
  });
  await handle.promptWhenReady("Earlier task context. ".repeat(200));
  return { root, handle, fake, owner, state, errors };
}

it("keeps native file-operation history through successive compactions", async () => {
  const f = await setup("worker");
  writeFileSync(join(f.root, "reference.txt"), "Reference material");
  writeFileSync(join(f.root, "implementation.txt"), "Before");
  f.fake.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("read", { path: "reference.txt" }),
        fauxToolCall("edit", {
          path: "implementation.txt",
          oldText: "Before",
          newText: "After",
        }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Implementation findings. ".repeat(100)),
  ]);
  try {
    await f.handle.promptWhenReady("Inspect and update the implementation");
    f.fake.setResponses(
      Array.from({ length: 4 }, () => fauxAssistantMessage("Native summary")),
    );
    await f.handle.session.compact();
    const compactions = () =>
      f.handle.manager
        .getEntries()
        .filter((entry) => entry.type === "compaction");
    const expected = {
      readFiles: ["reference.txt"],
      modifiedFiles: ["implementation.txt"],
      purpose: "evoresearch-native-compaction",
    };
    expect(compactions()).toHaveLength(1);
    expect(compactions()[0]!.details).toEqual(expected);

    f.fake.setResponses([
      fauxAssistantMessage(
        "Further findings without file operations. ".repeat(100),
      ),
    ]);
    await f.handle.promptWhenReady("Discuss the findings");
    f.fake.setResponses(
      Array.from({ length: 4 }, () =>
        fauxAssistantMessage("Updated native summary"),
      ),
    );
    await f.handle.session.compact();
    expect(compactions()).toHaveLength(2);
    expect(compactions()[1]!.details).toEqual(expected);
    expect(compactions()[1]!.summary).toContain("reference.txt");
    expect(compactions()[1]!.summary).toContain("implementation.txt");
    expect(f.errors).toEqual([]);
  } finally {
    f.owner.abort();
    await f.handle.abort();
    await f.handle.dispose();
  }
});

it.each(["worker", "reviewer"] as const)(
  "%s retains native split-turn compaction while recovering its failed summary request",
  async (role) => {
    const f = await setup(role);
    const session = f.handle.sessionRef();
    const running = f.handle.promptWhenReady("Continue the original task");
    try {
      await expect.poll(() => f.state.failures).toBe(1);
      expect(f.state.operation).toBe("summary");
      expect(f.fake.state.callCount).toBe(4);
      expect(f.handle.session.isCompacting).toBe(true);
      f.state.paused = false;
      await running;
      expect(f.fake.state.callCount).toBe(6);
      expect(f.handle.sessionRef()).toMatchObject({
        session_id: session.session_id,
        file_path: session.file_path,
      });
      const entries = f.handle.manager.getEntries();
      const compactions = entries.filter(
        (entry) => entry.type === "compaction",
      );
      expect(compactions).toHaveLength(1);
      expect(compactions[0]!.summary).toContain("Native summary sentinel");
      expect(compactions[0]!.summary).toContain("Turn Context (split turn)");
      expect(compactions[0]!.usage).toBeUndefined();
      expect(
        entries.some((entry) => entry.id === compactions[0]!.firstKeptEntryId),
      ).toBe(true);
      expect(entries.filter((entry) => entry.type === "usage")).toHaveLength(3);
      expect(
        entries.filter(
          (entry) => entry.type === "message" && entry.message.role === "user",
        ),
      ).toHaveLength(2);
      expect(JSON.stringify(f.handle.session.messages)).toContain(
        "Continued original task",
      );
      expect(f.errors).toEqual([]);
    } finally {
      f.state.paused = false;
      f.owner.abort();
      await f.handle.abort();
      await f.handle.dispose();
    }
  },
);

it.each(["operation", "owner"] as const)(
  "cancels an API-suspended native summary through its %s signal",
  async (cancel) => {
    const f = await setup("worker");
    const events: import("@earendil-works/pi-coding-agent").AgentSessionEvent[] =
      [];
    f.handle.subscribe((event) => events.push(event));
    const running = f.handle.promptWhenReady("Continue the original task");
    try {
      await expect.poll(() => f.state.failures).toBe(1);
      if (cancel === "owner") f.owner.abort();
      await f.handle.abort();
      await Promise.allSettled([running]);
      expect(f.owner.signal.aborted).toBe(cancel === "owner");
      expect(f.fake.state.callCount).toBe(4);
      expect(f.handle.session.isCompacting).toBe(false);
      expect(
        events.findLast((event) => event.type === "compaction_end"),
      ).toMatchObject({ aborted: true, errorMessage: undefined });
      expect(
        f.handle.manager
          .getEntries()
          .filter((entry) => entry.type === "compaction"),
      ).toHaveLength(0);
    } finally {
      f.state.paused = false;
      f.owner.abort();
      await f.handle.dispose();
    }
  },
);

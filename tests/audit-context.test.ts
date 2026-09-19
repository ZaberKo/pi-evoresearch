import { researchSpecFixture } from "../src/dev/fixture-spec.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import {
  bindRuntime,
  withRuntimeScope,
} from "../src/delegation/runtime-bridge.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelRuntime,
  SessionManager,
  DefaultResourceLoader,
  type ExtensionContext,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type {
  FrameworkConfig,
  Research,
  TaskSpec,
} from "../src/protocol/index.js";
import { roleGuard } from "../src/runner/guards.js";
import { parseReviewResult } from "../src/roles/review.js";
import { assertClosedBranch, reference } from "../src/pi/context.js";
import { createResearchSession } from "../src/pi/session.js";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "evo-audit-context-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const config: FrameworkConfig = {
  llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
  roles: {
    researcher: { model: "faux/test", thinking: "off" },
    worker: { model: "faux/test", thinking: "off" },
    reviewer: { model: "faux/test", thinking: "off" },
  },
  context: {
    researcher: {
      compact_at: 0.7,
      summary_tokens: 512,
      keep_recent_tokens: 64,
    },
    worker_inheritance: { summary_tokens: 512 },
  },
};
describe("independent context and role-boundary regressions", () => {
  it.each([
    "extensions: false",
    "isolated: true",
    "exclude_extensions: evoresearch",
  ])(
    "rejects a BOM-prefixed helper profile with %s just as the actual plugin parses it",
    async (restriction) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(join(root, ".pi", "agents"), { recursive: true });
      mkdirSync(agentDir);
      writeFileSync(
        join(root, ".pi", "agents", "explore.md"),
        "\uFEFF---\nname: Explore\n" +
          restriction +
          "\n---\nInspect source files.",
      );
      const guard = roleGuard("reviewer", {} as Research, undefined, true, {
        configRoot: root,
        agentDir,
        ownerSessionId: () => "reviewer-owner",
      });
      const blocked = await guard(
        {
          type: "tool_call",
          toolName: "Agent",
          toolCallId: "delegate",
          input: { subagent_type: "Explore" },
        } as ToolCallEvent,
        {
          cwd: root,
          sessionManager: { getSessionId: () => "reviewer-owner" },
        } as unknown as ExtensionContext,
      );
      expect(blocked).toMatchObject({ block: true });
    },
  );
  it("requires nonempty Markdown feedback", () => {
    expect(() =>
      parseReviewResult({ feedback: "  " }),
    ).toThrow("empty or invalid feedback");
    expect(
      parseReviewResult({

        feedback: "Candidate matches assignment: model.py:12",
      }).feedback,
    ).toBe("Candidate matches assignment: model.py:12");
  });
  it("rejects unclosed source interactions and orphan results using native session entries", () => {
    const root = directory(),
      manager = SessionManager.create(root, join(root, "sessions"));
    manager.appendMessage(
      fauxAssistantMessage(
        fauxToolCall("read", { path: "x" }, { id: "call" }),
        { stopReason: "toolUse" },
      ),
    );
    expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
      "unfinished tool",
    );
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "unknown",
      toolName: "read",
      content: [{ type: "text", text: "value" }],
      isError: false,
      timestamp: Date.now(),
    });
    expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
      "without its call",
    );
  });
  it.each(["manual", "automatic preflight", "manual user input"])(
    "does not run a queued model turn while %s compact rewrites context",
    async (mode) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      const parent = SessionManager.create(root, join(root, "sessions"));
      parent.appendMessage({
        role: "user",
        content: "Earlier discussion ".repeat(500),
        timestamp: Date.now(),
      });
      parent.appendMessage(
        fauxAssistantMessage("Research evidence ".repeat(500)),
      );
      parent.appendMessage({
        role: "user",
        content: "Recent request",
        timestamp: Date.now(),
      });
      const last = fauxAssistantMessage("Recent answer");
      if (mode === "automatic preflight")
        last.usage = { ...last.usage, input: 6000, totalTokens: 6000 };
      parent.appendMessage(last);
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
        tokensPerSecond: Infinity,
      });
      let modelCalls = 0;
      fake.setResponses(
        Array.from({ length: 2 }, () => () => {
          modelCalls++;
          return fauxAssistantMessage("Received the user message");
        }),
      );
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      let release!: () => void, entered!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const summarizing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const handle = await createResearchSession({
        role: "researcher",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        task: { spec: researchSpecFixture(), raw: "# Task" } as TaskSpec,
        initialPrompt: "Research",
        sessionRef: reference(parent),
        modelRuntime: runtime,
        summarize: async () => {
          entered();
          await released;
          return "Earlier research findings";
        },
        factsPrompt: "worker=abc metric=0.123456789",
      });
      try {
        const compact =
          mode !== "automatic preflight"
            ? handle.compactWhenIdle()
            : handle.session.prompt("Resume the recorded session.");
        await summarizing;
        if (mode === "automatic preflight")
          expect(handle.session.isStreaming).toBe(false);
        const delivery =
          mode === "manual user input"
            ? handle.promptWhenReady("New user steer", {
                streamingBehavior: "steer",
              })
            : handle.sendCustomMessage(
                {
                  customType: "evoresearch-inbox",
                  content: "New user steer",
                  display: true,
                  details: { message_ids: ["inbox-after-compact"] },
                },
                { triggerTurn: true, deliverAs: "steer" },
              );
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(modelCalls).toBe(0);
        release();
        await Promise.all([compact, delivery]);
        expect(modelCalls).toBe(mode === "automatic preflight" ? 2 : 1);
        const entries = handle.manager.getBranch();
        const compactIndex = entries.findLastIndex(
          (e) => e.type === "compaction",
        );
        const inboxIndex = entries.findIndex(
          (e) =>
            (e.type === "custom_message" &&
              e.customType === "evoresearch-inbox") ||
            (e.type === "message" &&
              e.message.role === "user" &&
              JSON.stringify(e.message.content).includes("New user steer")),
        );
        expect(inboxIndex).toBeGreaterThan(compactIndex);
        expect(
          JSON.stringify(handle.manager.buildSessionContext().messages),
        ).toContain("New user steer");
      } finally {
        release();
        await handle.dispose();
      }
    },
  );
  it("cancels a live manual summary and settles queued inbox delivery before disposing", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const parent = SessionManager.create(root, join(root, "sessions"));
    parent.appendMessage({
      role: "user",
      content: "Earlier discussion ".repeat(500),
      timestamp: Date.now(),
    });
    parent.appendMessage(
      fauxAssistantMessage("Research evidence ".repeat(500)),
    );
    parent.appendMessage({
      role: "user",
      content: "Recent request",
      timestamp: Date.now(),
    });
    parent.appendMessage(fauxAssistantMessage("Recent answer"));
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    let entered!: () => void,
      cancelled = false;
    const summarizing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      task: { spec: researchSpecFixture(), raw: "# Task" } as TaskSpec,
      initialPrompt: "Research",
      sessionRef: reference(parent),
      modelRuntime: runtime,
      summarize: ({ signal }) =>
        new Promise((_, reject) => {
          signal!.addEventListener(
            "abort",
            () => {
              cancelled = true;
              reject(new Error("Summary aborted"));
            },
            { once: true },
          );
          entered();
        }),
    });
    const compact = handle.compactWhenIdle();
    const compactFailure = expect(compact).rejects.toThrow("cancelled");
    await summarizing;
    const delivery = handle.sendCustomMessage(
      {
        customType: "evoresearch-inbox",
        content: "Queued user message",
        display: true,
      },
      { triggerTurn: true },
    );
    const deliveryFailure = expect(delivery).rejects.toThrow("disposed");
    await handle.dispose();
    await Promise.all([compactFailure, deliveryFailure]);
    expect(cancelled).toBe(true);
    expect(
      handle.manager.getBranch().some((e) => e.type === "compaction"),
    ).toBe(false);
    expect(JSON.stringify(handle.manager.getBranch())).not.toContain(
      "Queued user message",
    );
  });
  it("does not accept one result as closing two calls with the same pending ID", () => {
    const root = directory(),
      manager = SessionManager.create(root, join(root, "sessions"));
    manager.appendMessage(
      fauxAssistantMessage(
        [
          fauxToolCall("read", { path: "a" }, { id: "duplicate" }),
          fauxToolCall("read", { path: "b" }, { id: "duplicate" }),
        ],
        { stopReason: "toolUse" },
      ),
    );
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "duplicate",
      toolName: "read",
      content: [{ type: "text", text: "a" }],
      isError: false,
      timestamp: Date.now(),
    });
    expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
      "duplicate pending",
    );
  });

  it("a real Reviewer helper inherits the role guard: read-only shell passes, edits are denied", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    mkdirSync(join(root, ".pi"));
    const bridge = fileURLToPath(
      new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
    );
    writeFileSync(
      join(root, ".pi", "settings.json"),
      JSON.stringify({ extensions: [bridge] }),
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let denied = false,
      inspected = false;
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("Agent", {
          prompt: "Inspect implementation",
          description: "Inspect candidate",
          subagent_type: "general-purpose",
          model: "faux/test",
          run_in_background: false,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "printf inspected" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("write", {
          path: join(root, "forbidden.txt"),
          content: "modified",
        }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        const results = context.messages.filter(
          (message) => message.role === "toolResult",
        );
        inspected = results.some(
          (message) =>
            !message.isError &&
            JSON.stringify(message.content).includes("inspected"),
        );
        denied = results.some(
          (message) =>
            message.isError &&
            JSON.stringify(message.content).includes("Reviewer cannot edit"),
        );
        return fauxAssistantMessage(
          "Only recorded evidence will be inspected.",
        );
      },
      fauxAssistantMessage("Review helper finished."),
    ]);
    let owner: string | null = null;
    const unbind = bindRuntime("audit-review-helper", {
      providers: [fake.provider],
      queryTools: [],
      guard: roleGuard("reviewer", {} as Research, undefined, true, {
        configRoot: root,
        agentDir,
        ownerSessionId: () => owner,
      }),
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const handle = await withRuntimeScope("audit-review-helper", () =>
      createResearchSession({
        role: "reviewer",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        task: {} as TaskSpec,
        initialPrompt: "Review committed implementation",
        modelRuntime: runtime,
      }),
    );
    owner = handle.manager.getSessionId();
    try {
      await handle.session.prompt("Delegate source inspection.");
      expect(inspected).toBe(true);
      expect(denied).toBe(true);
      expect(existsSync(join(root, "forbidden.txt"))).toBe(false);
      expect(fake.state.callCount).toBe(5);
    } finally {
      await handle.dispose();
      unbind();
    }
  });

  it("verifies bridge discovery in the actual helper cwd, not only the owning project", async () => {
    const root = directory(),
      agentDir = join(root, "agent"),
      repo = join(root, "repo");
    const child = join(
      repo,
      ".evoresearch",
      "researches",
      "research",
      "worktrees",
      "worker",
    );
    const bridge = fileURLToPath(
      new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
    );
    mkdirSync(agentDir);
    mkdirSync(join(repo, ".pi"), { recursive: true });
    mkdirSync(child, { recursive: true });
    writeFileSync(
      join(repo, ".pi", "settings.json"),
      JSON.stringify({ extensions: [bridge] }),
    );
    const actualChildLoader = new DefaultResourceLoader({
      cwd: child,
      agentDir,
    });
    await actualChildLoader.reload();
    expect(actualChildLoader.getExtensions().extensions).toHaveLength(0);
    const guard = roleGuard("reviewer", {} as Research, undefined, true, {
      configRoot: repo,
      agentDir,
      bridgeEntry: bridge,
    });
    const event = {
      type: "tool_call",
      toolName: "Agent",
      toolCallId: "helper",
      input: { subagent_type: "Explore" },
    } as ToolCallEvent;
    const context = {
      cwd: child,
      sessionManager: { getSessionId: () => "owner" },
    } as unknown as ExtensionContext;
    expect(await guard(event, context)).toMatchObject({
      block: true,
      reason: expect.stringContaining("working directory cannot discover"),
    });
    mkdirSync(join(child, ".pi"));
    writeFileSync(
      join(child, ".pi", "settings.json"),
      JSON.stringify({ extensions: [bridge] }),
    );
    await actualChildLoader.reload();
    expect(
      actualChildLoader.getExtensions().extensions.map((e) => e.path),
    ).toContain(bridge);
    expect(await guard(event, context)).toBeUndefined();
  });
});

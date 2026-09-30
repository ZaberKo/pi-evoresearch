import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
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
import type { FrameworkConfig, Research } from "../src/protocol/index.js";
import { roleGuard } from "../src/runner/guards.js";
import { parseReviewResult } from "../src/roles/review.js";
import { assertClosedBranch, reference } from "../src/pi/context.js";
import { createResearchSession } from "./support/research-session.js";
import { AssistantActivity } from "../src/delegation/activity.js";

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
  dashboard_ip: "127.0.0.1",
  dashboard_port: 0,
  llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
  roles: {
    researcher: {
      model: "faux/test",
      thinkingLevel: "off",
      compaction: { reserveTokens: 640, keepRecentTokens: 64 },
    },
    worker: {
      model: "faux/test",
      thinkingLevel: "off",
      inheritance_summary_tokens: 512,
    },
    reviewer: { model: "faux/test", thinkingLevel: "off" },
  },
};
describe("independent context and role-boundary regressions", () => {
  it("runs extension shutdown with a live context when inherited summarization fails", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const parent = SessionManager.create(root, join(root, "sessions"));
    parent.appendMessage({
      role: "user",
      content: "Recorded parent implementation evidence",
      timestamp: Date.now(),
    });
    parent.appendMessage(fauxAssistantMessage("Measured parent result"));
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const shutdowns: string[] = [];
    await expect(
      createResearchSession({
        role: "worker",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        parentRef: reference(parent),
        initialPrompt: "Implement the next assignment",
        modelRuntime: runtime,
        summarize: async () => {
          throw new Error("Summary provider unavailable");
        },
        extensionFactories: [
          (pi) => {
            pi.on("session_shutdown", (_event, ctx) => {
              shutdowns.push(ctx.cwd);
            });
          },
        ],
      }),
    ).rejects.toThrow("Summary provider unavailable");
    expect(shutdowns).toEqual([root]);
  });
  it.each([
    { machine: "remote-host" },
    { worktree: true },
    { action: "schedule.create" },
    { workflow: "run-ci" },
  ])("leaves upstream helper options to the plugin: %j", async (input) => {
    const guard = roleGuard("reviewer", {} as Research, undefined, {
      ownerSessionId: () => "reviewer-owner",
    });
    expect(
      await guard(
        {
          type: "tool_call",
          toolName: "subagent",
          toolCallId: "delegate",
          input,
        } as ToolCallEvent,
        {
          cwd: directory(),
          sessionManager: { getSessionId: () => "reviewer-owner" },
        } as unknown as ExtensionContext,
      ),
    ).toBeUndefined();
  });
  it("requires nonempty Markdown feedback", () => {
    expect(() => parseReviewResult({ feedback: "  " })).toThrow(
      "empty or invalid feedback",
    );
    expect(
      parseReviewResult({
        feedback: "Candidate matches assignment: model.py:12",
        decision: "approved",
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
  it.each(["compact", "abort", "dispose"])(
    "handles %s during input preparation without starting overlapping or cancelled turns",
    async (operation) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      const parent = SessionManager.create(root, join(root, "sessions"));
      parent.appendMessage({
        role: "user",
        content: "Earlier discussion ".repeat(500),
        timestamp: Date.now(),
      });
      parent.appendMessage(fauxAssistantMessage("Earlier answer ".repeat(500)));
      parent.appendMessage({
        role: "user",
        content: "Recent request",
        timestamp: Date.now(),
      });
      parent.appendMessage(fauxAssistantMessage("Recent answer"));
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
        tokensPerSecond: Infinity,
      });
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      let releaseInput!: () => void,
        enteredInput!: () => void,
        releaseSummary!: () => void,
        enteredSummary!: () => void;
      const inputBlocked = new Promise<void>((resolve) => {
        releaseInput = resolve;
      });
      const inputEntered = new Promise<void>((resolve) => {
        enteredInput = resolve;
      });
      const summaryBlocked = new Promise<void>((resolve) => {
        releaseSummary = resolve;
      });
      const summaryEntered = new Promise<void>((resolve) => {
        enteredSummary = resolve;
      });
      let summaryStarted = false;
      let modelCalls = 0;
      fake.setResponses(
        Array.from({ length: 2 }, () => () => {
          modelCalls++;
          return fauxAssistantMessage("Received input");
        }),
      );
      const handle = await createResearchSession({
        role: "researcher",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "Research",
        sessionRef: reference(parent),
        modelRuntime: runtime,
        extensionFactories: [
          (pi) => {
            pi.on("before_agent_start", async (event) => {
              if (event.prompt === "First input") {
                enteredInput();
                await inputBlocked;
              }
            });
          },
        ],
        summarize: async () => {
          summaryStarted = true;
          enteredSummary();
          await summaryBlocked;
          return "Earlier research findings";
        },
      });
      const work: Promise<unknown>[] = [];
      try {
        const first = handle.promptWhenReady("First input");
        work.push(first);
        void first.catch(() => undefined);
        await inputEntered;
        expect(handle.session.isIdle).toBe(true);
        if (operation !== "compact") {
          const compact = handle.compactWhenIdle();
          const later = handle.promptWhenReady("Later input");
          work.push(compact, later);
          void compact.catch(() => undefined);
          void later.catch(() => undefined);
          if (operation === "abort") await handle.abort();
          else await handle.dispose();
          const reason = operation === "abort" ? "aborted" : "disposed";
          // Neither cancellation nor queued operations wait for the plugin hook.
          await expect(compact).rejects.toThrow(reason);
          await expect(later).rejects.toThrow(reason);
          expect(modelCalls).toBe(0);
          if (operation === "abort") {
            // A fresh input may run before the old plugin hook returns. The
            // aborted input must still never launch a second model request.
            await handle.promptWhenReady("New input after abort");
            expect(modelCalls).toBe(1);
          }
          releaseInput();
          await expect(first).rejects.toThrow(reason);
          expect(modelCalls).toBe(operation === "abort" ? 1 : 0);
          expect(JSON.stringify(handle.manager.getBranch())).not.toContain(
            "First input",
          );
          return;
        }
        const compact = handle.compactWhenIdle();
        const later = handle.promptWhenReady("Later input");
        work.push(compact, later);
        void compact.catch(() => undefined);
        void later.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(summaryStarted).toBe(false);
        releaseInput();
        await first;
        await summaryEntered;
        expect(modelCalls).toBe(1);
        releaseSummary();
        await Promise.all([compact, later]);
        expect(modelCalls).toBe(2);
        expect(
          JSON.stringify(handle.manager.buildSessionContext().messages),
        ).toContain("Later input");
      } finally {
        releaseInput();
        releaseSummary();
        await handle.dispose();
        await Promise.allSettled(work);
      }
    },
  );
  it.each([
    "manual",
    "automatic preflight",
    "manual user input",
    "manual with background helper",
  ])(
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
        last.usage = { ...last.usage, input: 7900, totalTokens: 7900 };
      parent.appendMessage(last);
      const fake = fauxProvider({
        provider: "faux",
        models: [
          {
            id: "test",
            // Manual compact tests must not auto-compact again after delivery.
            contextWindow: mode === "automatic preflight" ? 8192 : 32768,
            maxTokens: 2048,
          },
        ],
        tokensPerSecond: Infinity,
      });
      let modelCalls = 0;
      const receivedContexts: string[] = [];
      fake.setResponses(
        Array.from({ length: 2 }, () => (context) => {
          modelCalls++;
          receivedContexts.push(JSON.stringify(context));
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
      let summaryStarted = false;
      const activity = new AssistantActivity(() => undefined);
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
        initialPrompt: "Research",
        sessionRef: reference(parent),
        modelRuntime: runtime,
        activity,
        summarize: async () => {
          summaryStarted = true;
          entered();
          await released;
          return "Earlier research findings";
        },
        factsPrompt: "worker=abc metric=0.123456789",
      });
      try {
        if (mode === "manual with background helper")
          activity.toolCall("pending-helper", "subagent", {});
        const compact =
          mode !== "automatic preflight"
            ? handle.compactWhenIdle()
            : handle.promptWhenReady("Resume the recorded session.");
        if (mode === "manual with background helper") {
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(handle.session.isIdle).toBe(true);
          expect(summaryStarted).toBe(false);
          activity.toolResult(
            "pending-helper",
            "subagent",
            {
              runId: "helper",
              results: [{ index: 0, exitCode: 0 }],
            },
            [],
            false,
          );
        }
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
        // Steering admitted at startup may join the first request or the next
        // one. Both are valid; it must reach the model after compaction.
        expect(modelCalls).toBeGreaterThanOrEqual(1);
        expect(modelCalls).toBeLessThanOrEqual(
          mode === "automatic preflight" ? 2 : 1,
        );
        expect(
          receivedContexts.some((context) =>
            context.includes("New user steer"),
          ),
        ).toBe(true);
        const entries = handle.manager.getBranch();
        // The first compaction was held above. Pi may compact again after a
        // subsequent model response; the inbox need not come after that one.
        const compactIndex = entries.findIndex((e) => e.type === "compaction");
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
  it.each([false, true])(
    "drains a cancelled summary and queued inbox before disposal (helper shutdown fails: %s)",
    async (helperFailure) => {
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
        cancelled = false,
        closedAfterCancellation = false;
      const summarizing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const activity = new AssistantActivity(() => undefined);
      if (helperFailure)
        vi.spyOn(activity, "shutdown").mockRejectedValue(
          new Error("Helper shutdown failed"),
        );
      const handle = await createResearchSession({
        role: "researcher",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "Research",
        sessionRef: reference(parent),
        modelRuntime: runtime,
        activity,
        extensionFactories: [
          (pi) => {
            pi.on("session_shutdown", () => {
              closedAfterCancellation = cancelled;
            });
          },
        ],
        summarize: ({ signal }) =>
          new Promise((_, reject) => {
            signal!.addEventListener(
              "abort",
              () => {
                setTimeout(() => {
                  cancelled = true;
                  reject(new Error("Summary aborted"));
                }, 20);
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
      const disposal = handle.dispose();
      expect(handle.dispose()).toBe(disposal);
      if (helperFailure)
        await expect(disposal).rejects.toThrow("Helper shutdown failed");
      else await disposal;
      await Promise.all([compactFailure, deliveryFailure]);
      expect(cancelled).toBe(true);
      expect(closedAfterCancellation).toBe(true);
      expect(
        handle.manager.getBranch().some((e) => e.type === "compaction"),
      ).toBe(false);
      expect(JSON.stringify(handle.manager.getBranch())).not.toContain(
        "Queued user message",
      );
    },
  );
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
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let denied = false,
      inspected = false;
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("subagent", {
          task: "Inspect implementation",
          agent: "scout",
          model: "faux/test",
          async: false,
          context: "fresh",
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
            /Reviewer cannot use this tool|not found|Unknown tool|not available/.test(
              JSON.stringify(message.content),
            ),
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
      guard: roleGuard("reviewer", {} as Research, undefined, {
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

  it("does not require users to install a bridge in every helper working directory", async () => {
    const root = directory(),
      agentDir = join(root, "agent"),
      child = join(root, "worktrees", "worker");
    mkdirSync(agentDir);
    mkdirSync(child, { recursive: true });
    const loader = new DefaultResourceLoader({ cwd: child, agentDir });
    await loader.reload();
    expect(loader.getExtensions().extensions).toHaveLength(0);
    const guard = roleGuard("reviewer", {} as Research, undefined);
    expect(
      await guard(
        {
          type: "tool_call",
          toolName: "subagent",
          toolCallId: "helper",
          input: { agent: "scout", async: false },
        } as ToolCallEvent,
        {
          cwd: child,
          sessionManager: { getSessionId: () => "owner" },
        } as unknown as ExtensionContext,
      ),
    ).toBeUndefined();
  });
});

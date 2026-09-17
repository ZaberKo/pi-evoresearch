import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AssistantActivity } from "../src/delegation/activity.js";

const content = (text: string) => [{ type: "text", text }];
function fixture() {
  const manager = SessionManager.inMemory();
  const activity = new AssistantActivity(() => manager);
  const notify = (id: string, others?: { id: string; status: string }[]) =>
    manager.appendCustomMessageEntry(
      "subagent-notification",
      "Native result",
      true,
      { id, status: "completed", ...(others ? { others } : {}) },
    );
  return { manager, activity, notify };
}
it("keeps completed background work pending until its delayed notification is actually appended", () => {
  const { activity, notify } = fixture();
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("completed", { id: "a" });
  activity.lifecycle("created", { id: "a", isBackground: true });
  activity.toolResult(
    "a-call",
    "Agent",
    { agentId: "a", status: "background" },
    [],
    false,
  );
  for (let i = 0; i < 10; i++) expect(activity.ready(true)).toBe(false);
  notify("a");
  expect(activity.ready(false)).toBe(false);
  expect(activity.ready(true)).toBe(true);
});
it("releases grouped results only when all belonging helper results have arrived", () => {
  const { activity, notify } = fixture();
  for (const id of ["a", "b", "c"]) {
    activity.lifecycle("started", { id });
    activity.lifecycle("completed", { id });
  }
  notify("a", [{ id: "b", status: "completed" }]);
  expect(activity.count()).toBe(1);
  notify("c");
  expect(activity.count()).toBe(0);
});
it("foreground results consume completion without waiting for a nonexistent background notification", () => {
  const { activity } = fixture();
  activity.toolCall("a-call", "Agent", { run_in_background: false });
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("failed", { id: "a", status: "error" });
  activity.toolResult(
    "a-call",
    "Agent",
    { agentId: "a", status: "error" },
    content("Agent failed"),
    false,
  );
  expect(activity.ready(true)).toBe(true);
});
it("requires concrete IDs and structured confirmation instead of guessing handle mappings", () => {
  const { activity } = fixture();
  activity.toolCall("spawn", "Agent", { name: "my-helper" });
  activity.lifecycle("created", { id: "a" });
  activity.toolResult(
    "spawn",
    "Agent",
    { agentId: "a", status: "background" },
    [],
    false,
  );
  activity.lifecycle("failed", { id: "a" });
  for (const handle of ["my-helper", "explore", "explore-2", "@my-helper"])
    expect(
      activity.toolCall("get-" + handle, "get_subagent_result", {
        agent_id: handle,
      }),
    ).toMatchObject({
      block: true,
      reason: expect.stringContaining("Known IDs: a"),
    });
  activity.toolCall("get", "get_subagent_result", { agent_id: "a" });
  const read = activity.toolResult(
    "get",
    "get_subagent_result",
    undefined,
    content("任意格式的报告"),
    false,
  );
  expect(activity.ready(true)).toBe(false);
  expect(read).toBeDefined();
  expect(activity.confirmRead(read!)).toBe(true);
  expect(activity.ready(true)).toBe(true);
  expect(
    activity.toolCall("bad-resume", "Agent", { resume: "@my-helper" }),
  ).toMatchObject({ block: true });
  activity.toolCall("resume", "Agent", { resume: "a" });
  activity.toolResult(
    "resume",
    "Agent",
    { agentId: "a", status: "background" },
    [],
    false,
  );
  expect(activity.ready(true)).toBe(false);
});
it("does not treat a running or unknown result format as consumed", () => {
  const { activity } = fixture();
  activity.lifecycle("created", { id: "a" });
  activity.toolResult(
    "get-running",
    "get_subagent_result",
    undefined,
    content("Agent: a\nType: Explore | Status: running | Tool uses: 0"),
    false,
  );
  expect(activity.ready(true)).toBe(false);
  activity.lifecycle("completed", { id: "a" });
  activity.toolResult(
    "get-unknown",
    "get_subagent_result",
    undefined,
    content("Some future format"),
    false,
  );
  expect(activity.ready(true)).toBe(false);
  activity.toolResult(
    "misleading",
    "get_subagent_result",
    undefined,
    content("Agent: a\nType: Explore | Status: completed | Tool uses: 0"),
    false,
  );
  expect(activity.ready(true)).toBe(false);
});
it("keeps a resumed generation alive when an older queued notification arrives", () => {
  const { activity, notify } = fixture();
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("completed", { id: "a" });
  notify("a");
  expect(activity.count()).toBe(0);
  activity.toolCall("resume", "Agent", { resume: "a" });
  activity.lifecycle("started", { id: "a" });
  notify("a");
  activity.toolResult(
    "resume",
    "Agent",
    { agentId: "a", status: "background" },
    [],
    false,
  );
  expect(activity.ready(true)).toBe(false);
  activity.lifecycle("completed", { id: "a" });
  expect(activity.ready(true)).toBe(false);
  notify("a");
  expect(activity.ready(true)).toBe(true);
});
it("tracks queued helpers, observes accepted queued stops, and keeps running cancellations pending", () => {
  const { activity, notify } = fixture();
  activity.lifecycle("created", { id: "q" });
  activity.toolResult(
    "queued",
    "Agent",
    { agentId: "q", status: "background" },
    content("Agent queued in background.\nAgent ID: q"),
    false,
  );
  activity.rpcAccepted("stop", "q");
  expect(activity.ready(true)).toBe(true);
  activity.lifecycle("started", { id: "r" });
  activity.rpcAccepted("stop", "r");
  expect(activity.ready(true)).toBe(false);
  activity.lifecycle("failed", { id: "r" });
  expect(activity.ready(true)).toBe(false);
  notify("r");
  expect(activity.ready(true)).toBe(true);
});
it("counts pending foreground tool calls even before the plugin emits started", () => {
  const { activity } = fixture();
  activity.toolCall("queued-foreground", "Agent", { run_in_background: false });
  expect(activity.ready(true)).toBe(false);
  activity.toolResult(
    "queued-foreground",
    "Agent",
    undefined,
    content("Startup failed"),
    true,
  );
  expect(activity.ready(true)).toBe(true);
});
it("tracks Workflow ownership until native completion and ignores inherited parent work", () => {
  const { manager, activity, notify } = fixture();
  manager.appendMessage({
    role: "toolResult",
    toolName: "SubagentWorkflow",
    toolCallId: "inherited",
    content: [],
    details: { taskId: "parent-wf" },
    isError: false,
    timestamp: Date.now(),
  });
  manager.appendCustomMessageEntry("evoresearch-task", "Own task", false);
  expect(activity.count()).toBe(0);
  activity.toolCall("wf", "SubagentWorkflow", {});
  expect(activity.count()).toBe(1);
  activity.toolResult(
    "wf",
    "SubagentWorkflow",
    { taskId: "own-wf" },
    [],
    false,
  );
  expect(activity.count()).toBe(1);
  notify("own-wf");
  expect(activity.count()).toBe(0);
});
it("does not reopen a Workflow whose notification beat its tool result", () => {
  const { activity, notify } = fixture();
  activity.toolCall("wf", "SubagentWorkflow", {});
  notify("wf-id");
  activity.toolResult("wf", "SubagentWorkflow", { taskId: "wf-id" }, [], false);
  expect(activity.ready(true)).toBe(true);
});
it("does not let another session or the process-global plugin manager hold a role open", () => {
  const a = fixture(),
    b = fixture();
  a.activity.lifecycle("started", { id: "a" });
  b.notify("a");
  expect(a.activity.ready(true)).toBe(false);
  expect(b.activity.ready(true)).toBe(true);
  const symbol = Symbol.for("pi-subagents:manager");
  const registry = globalThis as Record<symbol, unknown>;
  const before = registry[symbol];
  registry[symbol] = { hasRunning: () => true };
  try {
    expect(b.activity.ready(true)).toBe(true);
  } finally {
    if (before === undefined) delete registry[symbol];
    else registry[symbol] = before;
  }
});

it.each(["Agent", "SubagentWorkflow"] as const)(
  "observes real %s delivery on its own Session bus without counting a different Session",
  async (toolName) => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import(
      "@earendil-works/pi-ai"
    );
    const { createResearchSession } = await import("../src/pi/session.js");
    const { bindRuntime, withRuntimeScope } = await import(
      "../src/delegation/runtime-bridge.js"
    );
    const { activityExtension } = await import("../src/delegation/activity.js");
    const { mergeConfig } = await import("../src/config/index.js");
    const root = await mkdtemp(join(tmpdir(), "evo-owned-helper-"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    await mkdir(join(root, ".pi"));
    await writeFile(
      join(root, ".pi", "settings.json"),
      JSON.stringify({
        extensions: [
          fileURLToPath(
            new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
          ),
        ],
      }),
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let dispatched = false;
    fake.setResponses(
      Array.from({ length: 12 }, () => (context) => {
        const serialized = JSON.stringify(context.messages);
        if (serialized.includes("NATIVE_HELPER_ONLY"))
          return fauxAssistantMessage("Inspected the evidence.");
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            toolName === "Agent"
              ? fauxToolCall("Agent", {
                  subagent_type: "general-purpose",
                  prompt: "NATIVE_HELPER_ONLY",
                  description: "Inspect evidence",
                  run_in_background: true,
                  inherit_context: false,
                  model: "faux/test",
                })
              : fauxToolCall("SubagentWorkflow", {
                  script:
                    'export const meta = { name: "observe", description: "Inspect evidence" }; return "Workflow evidence inspected";',
                }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Helper result acknowledged.");
      }),
    );
    const scope = "activity-real-" + root;
    const unbind = bindRuntime(scope, {
      providers: [fake.provider],
      queryTools: [],
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    let handle: Awaited<ReturnType<typeof createResearchSession>> | undefined;
    const activity = new AssistantActivity(() => handle?.manager);
    const otherSession = fixture();
    let unfinishedAtCompletion = false;
    const config = mergeConfig().effective;
    config.roles.worker = { model: "faux/test", thinking: "off" };
    try {
      handle = await withRuntimeScope(scope, () =>
        createResearchSession({
          role: "worker",
          cwd: root,
          configRoot: root,
          agentDir,
          config,
          task: {} as import("../src/protocol/index.js").TaskSpec,
          initialPrompt: "Inspect through a background helper.",
          modelRuntime: runtime,
          extensionFactories: [
            activityExtension(activity),
            (pi) => {
              pi.events.on("subagents:completed", () => {
                unfinishedAtCompletion = activity.count() > 0;
                expect(otherSession.activity.count()).toBe(0);
              });
              pi.on("tool_result", (event) => {
                if (event.toolName === "SubagentWorkflow")
                  unfinishedAtCompletion = activity.count() > 0;
              });
            },
          ],
        }),
      );
      await handle.session.prompt("Begin inspection.");
      const deadline = Date.now() + 10000;
      while (
        Date.now() < deadline &&
        (activity.count() || !handle.session.isIdle)
      )
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unfinishedAtCompletion).toBe(true);
      expect(activity.ready(handle.session.isIdle)).toBe(true);
      const notices = handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-notification",
        );
      expect(notices).toHaveLength(1);
    } finally {
      await handle?.dispose();
      unbind();
      await rm(root, { recursive: true, force: true });
    }
  },
  15000,
);

it("observes queued RPC/scheduler starts and successful consumption without issuing plugin commands", async () => {
  const { EventEmitter } = await import("node:events");
  const { activityExtension } = await import("../src/delegation/activity.js");
  const bus = new EventEmitter();
  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const { activity } = fixture();
  const api = {
    events: {
      on: (name: string, listener: (...args: unknown[]) => void) => {
        bus.on(name, listener);
        return () => {
          bus.off(name, listener);
        };
      },
      emit: () => {
        throw new Error("Tracker must never send plugin commands");
      },
    },
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      hooks.set(name, handler);
    },
  };
  await activityExtension(activity)(
    api as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI,
  );
  bus.emit("subagents:rpc:spawn", { requestId: "spawn" });
  bus.emit("subagents:rpc:spawn:reply:spawn", {
    success: true,
    data: { id: "queued" },
  });
  expect(activity.count()).toBe(1);
  bus.emit("subagents:rpc:stop", { requestId: "stop", agentId: "queued" });
  bus.emit("subagents:rpc:stop:reply:stop", { success: true });
  expect(activity.count()).toBe(0);
  bus.emit("subagents:scheduled", { type: "fired", agentId: "scheduled" });
  expect(activity.count()).toBe(1);
  bus.emit("subagents:started", { id: "scheduled" });
  bus.emit("subagents:completed", { id: "scheduled" });
  bus.emit("subagents:rpc:consume", {
    requestId: "consume",
    agentId: "scheduled",
  });
  bus.emit("subagents:rpc:consume:reply:consume", { success: true });
  expect(activity.count()).toBe(0);
  hooks.get("session_shutdown")!();
  expect(bus.eventNames()).toEqual([]);
});

it("does not reopen a completed RPC helper when its spawn reply arrives late", () => {
  const { activity, notify } = fixture();
  activity.lifecycle("started", { id: "rpc-helper" });
  activity.lifecycle("completed", { id: "rpc-helper" });
  notify("rpc-helper");
  expect(activity.count()).toBe(0);
  activity.externalQueued("rpc-helper");
  expect(activity.count()).toBe(0);
});

it("does not reopen a completed helper when resume fails or has no successful agent result", () => {
  const { activity } = fixture();
  activity.toolResult(
    "initial",
    "Agent",
    { agentId: "a", status: "completed" },
    [],
    false,
  );
  for (const [id, isError] of [
    ["failed", true],
    ["refused", false],
  ] as const) {
    activity.toolCall(id, "Agent", { resume: "a" });
    expect(activity.ready(true)).toBe(false);
    activity.toolResult(
      id,
      "Agent",
      undefined,
      content("Resume refused"),
      isError,
    );
    expect(activity.ready(true)).toBe(true);
  }
});
it("preserves a notification delivered while a failed resume was pending", () => {
  const { activity, notify } = fixture();
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("completed", { id: "a" });
  activity.toolCall("failed-resume", "Agent", { resume: "a" });
  notify("a");
  activity.toolResult("failed-resume", "Agent", undefined, [], true);
  expect(activity.ready(true)).toBe(true);
});
it("does not reopen a resumed run that already completed before its tool result", () => {
  const { activity, notify } = fixture();
  activity.toolResult(
    "old",
    "Agent",
    { agentId: "a", status: "completed" },
    [],
    false,
  );
  activity.toolCall("resume", "Agent", { resume: "a" });
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("completed", { id: "a" });
  notify("a");
  activity.toolResult(
    "resume",
    "Agent",
    { agentId: "a", status: "background" },
    [],
    false,
  );
  expect(activity.ready(true)).toBe(true);
});
it("ignores a stale consume reply after the helper has resumed into a new queued run", () => {
  const { activity } = fixture();
  activity.lifecycle("created", { id: "a" });
  const accepted = activity.rpcReply("consume", "a");
  activity.rpcAccepted("stop", "a");
  activity.lifecycle("created", { id: "a" });
  accepted();
  expect(activity.ready(true)).toBe(false);
});

it("does not infer queued or completed states from Agent prose", () => {
  const { activity } = fixture();
  activity.toolResult(
    "unknown",
    "Agent",
    { agentId: "a", status: "background" },
    content("Agent queued in background. All work completed successfully."),
    false,
  );
  activity.rpcAccepted("stop", "a");
  expect(activity.ready(true)).toBe(false);
  activity.rpcAccepted("consume", "a");
  expect(activity.ready(true)).toBe(false);
  activity.lifecycle("completed", { id: "a" });
  expect(activity.ready(true)).toBe(true);
});
it("wait:true can confirm a queued helper after it starts and finishes, while an ordinary racing read cannot", () => {
  for (const wait of [false, true]) {
    const { activity } = fixture();
    activity.lifecycle("created", { id: "a" });
    const guard = activity.toolCall("get", "get_subagent_result", {
      agent_id: "a",
      wait,
    });
    if (!wait)
      expect(guard).toMatchObject({
        block: true,
        reason: expect.stringContaining('agent_id: "a", wait: true'),
      });
    else expect(guard).toBeUndefined();
    activity.lifecycle("started", { id: "a" });
    activity.lifecycle("completed", { id: "a" });
    const read = activity.toolResult(
      "get",
      "get_subagent_result",
      undefined,
      content("Agent: a\nType: Explore | Status: completed"),
      false,
    );
    expect(Boolean(read)).toBe(wait);
    expect(activity.ready(true)).toBe(false);
    if (read) expect(activity.confirmRead(read)).toBe(true);
  }
});
it("does not let a confirmation for an earlier run consume a resumed run", () => {
  const { activity } = fixture();
  activity.lifecycle("started", { id: "a" });
  activity.lifecycle("completed", { id: "a" });
  activity.toolCall("get", "get_subagent_result", { agent_id: "a" });
  const read = activity.toolResult(
    "get",
    "get_subagent_result",
    undefined,
    [],
    false,
  )!;
  activity.lifecycle("started", { id: "a" });
  expect(activity.confirmRead(read)).toBe(false);
  expect(activity.ready(true)).toBe(false);
});
it.each([true, false])(
  "confirms requested results only with a successful public consume reply: %s",
  async (success) => {
    const { EventEmitter } = await import("node:events");
    const { activityExtension } = await import("../src/delegation/activity.js");
    const bus = new EventEmitter();
    const hooks = new Map<string, (event?: any) => unknown>();
    const { activity, manager } = fixture();
    const requests: unknown[] = [];
    // Register upstream first, as in Pi: replies may be synchronous.
    bus.on("subagents:rpc:consume", (request) => {
      requests.push(request);
      bus.emit("subagents:rpc:consume:reply:" + request.requestId, { success });
    });
    await activityExtension(activity)({
      events: {
        on: (name: string, listener: (...args: unknown[]) => void) => {
          bus.on(name, listener);
          return () => {
            bus.off(name, listener);
          };
        },
        emit: (name: string, value: unknown) => {
          bus.emit(name, value);
        },
      },
      on: (name: string, handler: (event?: any) => unknown) => {
        hooks.set(name, handler);
      },
      appendEntry: (kind: string, value: unknown) =>
        manager.appendCustomEntry(kind, value),
    } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);
    bus.emit("subagents:created", { id: "a" });
    bus.emit("subagents:completed", { id: "a" });
    manager.appendCustomEntry("subagents:record", {
      id: "a",
      status: "completed",
    });
    expect(requests).toHaveLength(0);
    hooks.get("tool_call")!({
      toolCallId: "get",
      toolName: "get_subagent_result",
      input: { agent_id: "a" },
    });
    hooks.get("tool_result")!({
      toolCallId: "get",
      toolName: "get_subagent_result",
      isError: false,
      content: content("An unrelated report format with no status header"),
    });
    expect(requests).toHaveLength(1);
    expect(activity.ready(true)).toBe(success);
    expect(new AssistantActivity(() => manager).ready(true)).toBe(success);
    hooks.get("session_shutdown")!();
    // Only the fake upstream listener remains; no missed synchronous replies leak.
    expect(bus.eventNames()).toEqual(["subagents:rpc:consume"]);
  },
);
it("reconstructs a resumed background run from native structured entries after an older receipt", () => {
  const { manager } = fixture();
  manager.appendCustomEntry("evoresearch-subagent-consumed", {
    id: "a",
    finished: true,
  });
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "resume",
        name: "Agent",
        arguments: { resume: "a" },
      },
    ],
    api: "openai-responses",
    provider: "test",
    model: "test",
    timestamp: Date.now(),
    stopReason: "toolUse",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  manager.appendMessage({
    role: "toolResult",
    toolName: "Agent",
    toolCallId: "resume",
    content: [],
    details: { agentId: "a", status: "background" },
    isError: false,
    timestamp: Date.now(),
  });
  expect(new AssistantActivity(() => manager).ready(true)).toBe(false);
  manager.appendCustomEntry("subagents:record", {
    id: "a",
    status: "completed",
  });
  manager.appendCustomMessageEntry("subagent-notification", "Result", true, {
    id: "a",
    status: "completed",
  });
  expect(new AssistantActivity(() => manager).ready(true)).toBe(true);
});
it("records delivery during stop without settling before cleanup and restores that distinction", () => {
  const { activity, manager } = fixture();
  manager.appendMessage({
    role: "toolResult",
    toolName: "Agent",
    toolCallId: "spawn",
    content: [],
    details: { agentId: "a", status: "background" },
    isError: false,
    timestamp: Date.now(),
  });
  activity.lifecycle("started", { id: "a" });
  activity.rpcAccepted("stop", "a");
  activity.rpcAccepted("consume", "a");
  expect(activity.ready(true)).toBe(false);
  expect(new AssistantActivity(() => manager).ready(true)).toBe(false);
  activity.lifecycle("failed", { id: "a" });
  manager.appendCustomEntry("subagents:record", { id: "a", status: "stopped" });
  expect(activity.ready(true)).toBe(true);
  expect(new AssistantActivity(() => manager).ready(true)).toBe(true);
});
it.each(["stop", "consume"] as const)(
  "persists externally confirmed %s so restart does not wait for a cancelled notification",
  (method) => {
    const { activity, manager } = fixture();
    manager.appendMessage({
      role: "toolResult",
      toolName: "Agent",
      toolCallId: "spawn",
      content: [],
      details: { agentId: "a", status: "background" },
      isError: false,
      timestamp: Date.now(),
    });
    activity.lifecycle("created", { id: "a" });
    if (method === "consume") {
      activity.lifecycle("started", { id: "a" });
      activity.lifecycle("completed", { id: "a" });
      manager.appendCustomEntry("subagents:record", {
        id: "a",
        status: "completed",
      });
    }
    activity.rpcAccepted(method, "a");
    expect(activity.ready(true)).toBe(true);
    expect(new AssistantActivity(() => manager).ready(true)).toBe(true);
  },
);

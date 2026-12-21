import { installChildModel } from "../support/child-model.js";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import {
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  AssistantActivity,
  activityExtension,
} from "../../src/delegation/activity.js";

function fixture(waitToolName = "bg_wait") {
  const manager = SessionManager.inMemory();
  const activity = new AssistantActivity(() => manager);
  activity.waitToolName = waitToolName;
  const bus = new EventEmitter();
  const notices: Parameters<ExtensionAPI["sendMessage"]>[0][] = [];
  const hooks = new Map<string, (...args: any[]) => unknown>();
  const api = {
    events: {
      on(name: string, handler: (data: unknown) => void) {
        bus.on(name, handler);
        return () => {
          bus.off(name, handler);
        };
      },
      emit(name: string, data: unknown) {
        bus.emit(name, data);
      },
    },
    on(name: string, handler: (...args: any[]) => unknown) {
      hooks.set(name, handler);
    },
    sendMessage(message: Parameters<ExtensionAPI["sendMessage"]>[0]) {
      notices.push(message);
    },
  } as unknown as ExtensionAPI;
  activityExtension(activity)(api);
  const wrapped = activity.wrapPi(api);
  const sessionId = manager.getSessionId();
  const started = (id: string, timestamp = 100) =>
    bus.emit("subagent:async-started", { id, sessionId, timestamp });
  const complete = (id: string, fields = {}) =>
    bus.emit("subagent:async-complete", {
      id,
      sessionId,
      timestamp: 200,
      notificationDeliveredAt: 201,
      ...fields,
    });
  const send = () =>
    wrapped.sendMessage(
      {
        customType: "subagent-notify",
        content: "Arbitrary upstream Markdown; no IDs or status prose.",
        display: false,
      },
      { triggerTurn: true },
    );
  const append = (index = 0) => {
    const message = notices[index]!;
    manager.appendCustomMessageEntry(
      message.customType,
      message.content,
      message.display,
      message.details,
    );
  };
  return {
    manager,
    activity,
    bus,
    hooks,
    api,
    wrapped,
    notices,
    sessionId,
    started,
    complete,
    send,
    append,
  };
}

it("separates completion from native batched notification consumption", () => {
  const f = fixture();
  f.started("a");
  f.complete("a", { notificationDeliveredAt: undefined });
  expect(f.activity.ready(true)).toBe(false);
  f.send();
  f.complete("a");
  expect(f.activity.ready(true)).toBe(false);
  f.append();
  expect(f.activity.ready(false)).toBe(false);
  expect(f.activity.ready(true)).toBe(true);
});

it("one native grouped notice releases only the completed runs covered by accepted receipts", () => {
  const f = fixture();
  for (const id of ["a", "b", "c"]) f.started(id);
  f.send();
  f.complete("a");
  f.complete("b");
  f.append();
  expect(f.activity.count()).toBe(1);
  f.send();
  f.complete("c");
  f.append(1);
  expect(f.activity.count()).toBe(0);
});

it("interleaving a success flush with a failure notice cannot acknowledge either too early", () => {
  const f = fixture();
  f.started("success");
  f.started("failure");
  f.send();
  f.send();
  f.complete("success");
  f.complete("failure", { success: false });
  f.append(1);
  expect(f.activity.count()).toBe(2);
  f.append(0);
  expect(f.activity.count()).toBe(0);
});

it("accepts a receipt after the notice has already reached the conversation", () => {
  const f = fixture();
  f.started("a");
  f.send();
  f.append();
  expect(f.activity.count()).toBe(1);
  f.complete("a");
  expect(f.activity.count()).toBe(0);
});

it("preserves native notification content, options and metadata", () => {
  const f = fixture();
  const message = {
    customType: "subagent-notify",
    content: "**original**",
    display: true,
    details: { upstream: 1 },
  };
  f.wrapped.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
  expect(f.notices[0]).toMatchObject(message);
  expect(f.notices[0]?.details).toMatchObject({
    evoresearch_delivery_token: expect.any(String),
  });
});

it.each([false, true])(
  "foreground tool returns settle without notifications, isError=%s",
  (isError) => {
    const f = fixture();
    f.activity.toolCall("call", "subagent", { agent: "scout", async: false });
    expect(f.activity.count()).toBe(1);
    f.activity.toolResult(
      "call",
      "subagent",
      {
        mode: "single",
        runId: "foreground",
        results: [{ index: 0, exitCode: isError ? 1 : 0 }],
      },
      [],
      isError,
    );
    expect(f.activity.ready(true)).toBe(true);
  },
);

it.each(["bg_wait", "subagent_wait"])(
  "an error from %s still delivers its structured failed completion",
  (waitToolName) => {
    const f = fixture(waitToolName);
    f.started("failed");
    f.activity.toolCall("wait", waitToolName, { id: "failed" });
    f.activity.toolResult(
      "wait",
      waitToolName,
      {
        mode: "management",
        results: [],
        completions: [{ runId: "failed", success: false }],
      },
      [],
      true,
    );
    expect(f.activity.count()).toBe(0);
    expect(new AssistantActivity(() => f.manager).count()).toBe(0);
  },
);

it("a timed out wait, status or accepted stop request is not a terminal result", () => {
  const f = fixture();
  f.started("running");
  for (const action of ["status", "stop"]) {
    f.activity.toolCall(action, "subagent", { action, id: "running" });
    f.activity.toolResult(
      action,
      "subagent",
      { mode: "management", results: [] },
      [{ type: "text", text: "completed" }],
      false,
    );
  }
  f.activity.toolCall("wait", "bg_wait", { id: "running", timeoutMs: 1 });
  f.activity.toolResult(
    "wait",
    "bg_wait",
    {
      mode: "management",
      results: [],
      wait: { reason: "window_elapsed", activeRunIds: ["running"] },
    },
    [],
    false,
  );
  expect(f.activity.count()).toBe(1);
});

it("native wait subscriptions deliver exact completions without interpreting their outcome text", () => {
  const f = fixture();
  f.started("a");
  f.manager.appendCustomMessageEntry(
    "subagent-wait-subscription",
    "Localized text",
    true,
    { runId: "a", outcome: "timed out" },
  );
  expect(f.activity.count()).toBe(1);
  f.manager.appendCustomMessageEntry(
    "subagent-wait-subscription",
    "Localized text",
    true,
    { completions: [{ runId: "a" }] },
  );
  expect(f.activity.count()).toBe(0);
});

it("ignores another role's started/completed events and uncorrelated process proof", () => {
  const f = fixture();
  f.bus.emit("subagent:async-started", {
    id: "other",
    sessionId: "another-session",
  });
  f.bus.emit("subagent:async-complete", {
    id: "other",
    sessionId: "another-session",
    notificationDeliveredAt: 5,
  });
  f.bus.emit("subagent:process-terminal", {
    runId: "other",
    state: "observed",
  });
  expect(f.activity.count()).toBe(0);
});

it("replays durable receipts and pending native delivery across tracker reconstruction", () => {
  const f = fixture();
  f.started("a");
  f.send();
  f.complete("a");
  const recovered = new AssistantActivity(() => f.manager);
  expect(recovered.count()).toBe(1);
  f.append();
  expect(recovered.count()).toBe(0);
  expect(new AssistantActivity(() => f.manager).count()).toBe(0);
});

it("does not inherit ownership of a parent's helpers across the session scope boundary", () => {
  const f = fixture();
  f.started("parent");
  f.manager.appendCustomEntry("evoresearch.usage_scope", {
    session_id: f.manager.getSessionId(),
  });
  expect(new AssistantActivity(() => f.manager).count()).toBe(0);
});

it("replayed tool results retain unresolved async work without reading result prose", () => {
  const f = fixture();
  f.manager.appendMessage({
    role: "toolResult",
    toolCallId: "launch",
    toolName: "subagent",
    content: [{ type: "text", text: "Everything completed" }],
    details: { mode: "single", results: [], runId: "a", asyncId: "a" },
    isError: false,
    timestamp: Date.now(),
  });
  expect(f.activity.count()).toBe(1);
});

it.each(["aborted", "error", "deferred"] as const)(
  "does not wait for unexecuted tool calls in a %s response after reopening",
  (stopReason) => {
    const f = fixture();
    f.manager.appendMessage(
      fauxAssistantMessage(
        fauxToolCall("subagent", { agent: "scout", task: "Not dispatched" }),
        { stopReason },
      ),
    );
    const recovered = new AssistantActivity(() => f.manager);
    recovered.waitToolName = f.activity.waitToolName;
    expect(recovered.ready(true)).toBe(true);

    // An earlier helper may still be active despite the parent's failed reply.
    f.started("real-helper");
    expect(recovered.count()).toBe(1);
    expect(recovered.ready(true)).toBe(false);
    f.manager.appendMessage({
      role: "toolResult",
      toolCallId: "wait-result",
      toolName: "bg_wait",
      content: [],
      details: { completions: [{ runId: "real-helper", success: false }] },
      isError: true,
      timestamp: Date.now(),
    });
    expect(recovered.ready(true)).toBe(true);
    const reopened = new AssistantActivity(() => f.manager);
    reopened.waitToolName = f.activity.waitToolName;
    expect(reopened.ready(true)).toBe(true);
  },
);

it.each(["subagent_resume", "subagent"])(
  "%s: a failed resume keeps its previous completion consumed; successful revival owns new work",
  (tool) => {
    const f = fixture();
    const input =
      tool === "subagent"
        ? { action: "resume", id: "a" }
        : { id: "a", message: "Continue" };
    f.started("a");
    f.send();
    f.complete("a");
    f.append();
    expect(f.activity.count()).toBe(0);
    f.activity.toolCall("bad", tool, input);
    f.activity.toolResult(
      "bad",
      tool,
      { mode: "management", results: [] },
      [],
      true,
    );
    expect(f.activity.count()).toBe(0);
    f.activity.toolCall("resume", tool, input);
    f.activity.toolResult(
      "resume",
      tool,
      { mode: "single", runId: "a", asyncId: "a", results: [] },
      [],
      false,
    );
    expect(f.activity.count()).toBe(1);
  },
);

it("an old notification cannot complete a new generation of the same run", () => {
  const f = fixture();
  f.started("a");
  f.send();
  f.complete("a");
  f.append();
  expect(f.activity.count()).toBe(0);
  f.started("a", 300);
  f.complete("a", { timestamp: 200 });
  expect(f.activity.count()).toBe(1);
});

it("requires process exit proof during shutdown even when the wall clock jumps", async () => {
  const f = fixture();
  f.started("a");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  let stopRequested = false;
  f.bus.on("subagents:rpc:v1:request", (request) => {
    stopRequested ||= request.method === "stop";
    clock.mockReturnValue(now + 60_000);
    f.bus.emit("subagents:rpc:v1:reply:" + request.requestId, {
      success: true,
      data: { runId: "a", state: "stopping" },
    });
    setTimeout(
      () =>
        f.bus.emit("subagent:process-terminal", {
          runId: "a",
          state: "observed",
        }),
      5,
    );
  });
  try {
    await expect(f.activity.shutdown(500)).resolves.toBeUndefined();
    expect(stopRequested).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it("fails shutdown explicitly when a running child cannot be confirmed stopped", async () => {
  const f = fixture();
  f.started("a");
  f.bus.on("subagents:rpc:v1:request", (request) =>
    f.bus.emit("subagents:rpc:v1:reply:" + request.requestId, {
      success: true,
      data: { state: "stopping" },
    }),
  );
  await expect(f.activity.shutdown(30)).rejects.toThrow(
    "did not acknowledge termination",
  );
});

it("removes every lifecycle subscription on session shutdown", () => {
  const f = fixture();
  expect(f.bus.listenerCount("subagent:async-started")).toBe(1);
  f.hooks.get("session_shutdown")?.();
  expect(f.bus.eventNames()).toEqual([]);
});

it("detached foreground siblings remain pending until each native completion enters the transcript", () => {
  const f = fixture();
  f.wrapped.events.on("subagent:foreground-complete", () => f.send());
  f.activity.toolCall("parallel", "subagent", {
    agent: "scout",
    async: false,
    count: 2,
  });
  f.activity.toolResult(
    "parallel",
    "subagent",
    {
      mode: "parallel",
      runId: "parallel",
      results: [
        { index: 0, detached: true },
        { index: 1, detached: true },
      ],
    },
    [],
    false,
  );
  f.bus.emit("subagent:foreground-complete", {
    runId: "parallel",
    sessionId: f.sessionId,
    taskIndex: 1,
  });
  f.append();
  expect(f.activity.count()).toBe(1);
  f.bus.emit("subagent:foreground-complete", {
    runId: "parallel",
    sessionId: f.sessionId,
    taskIndex: 0,
  });
  expect(f.activity.count()).toBe(1);
  f.append(1);
  expect(f.activity.count()).toBe(0);
  expect(new AssistantActivity(() => f.manager).count()).toBe(0);
});

it("does not silently acknowledge a completion when the host forgot to wrap the upstream extension", () => {
  const manager = SessionManager.inMemory();
  const activity = new AssistantActivity(() => manager);
  activity.lifecycle("started", {
    id: "a",
    sessionId: manager.getSessionId(),
    timestamp: 1,
  });
  expect(() =>
    activity.lifecycle("complete", {
      id: "a",
      sessionId: manager.getSessionId(),
      timestamp: 2,
      notificationDeliveredAt: 2,
    }),
  ).toThrow("wrapped extension API");
  expect(activity.count()).toBe(1);
});

it("recovers accepted but unrecorded native text exactly once, keeping its delivery token", () => {
  const f = fixture();
  f.started("a");
  f.send();
  f.complete("a");
  const recovered = new AssistantActivity(() => f.manager);
  recovered.wrapPi(f.api);
  recovered.attach(f.manager);
  expect(f.notices).toHaveLength(2);
  expect(f.notices[1]).toEqual(f.notices[0]);
  expect(recovered.count()).toBe(1);
  f.append(1);
  expect(recovered.count()).toBe(0);
  const again = new AssistantActivity(() => f.manager);
  again.wrapPi(f.api);
  again.attach(f.manager);
  expect(f.notices).toHaveLength(2);
  expect(again.count()).toBe(0);
});

it("leaves queued messages without a watcher acceptance receipt to upstream recovery", () => {
  const f = fixture();
  f.started("a");
  f.send();
  const recovered = new AssistantActivity(() => f.manager);
  recovered.wrapPi(f.api);
  recovered.attach(f.manager);
  expect(f.notices).toHaveLength(1);
  expect(recovered.count()).toBe(1);
});

it("uses a workflow's structured terminal child inventory without consuming an unfinished sibling", () => {
  const f = fixture();
  f.started("workflow");
  f.started("finished");
  f.started("unfinished");
  f.send();
  f.complete("workflow", {
    workflowChildren: {
      children: [
        { runId: "finished", state: "completed" },
        { runId: "unfinished", state: "running" },
      ],
    },
  });
  expect(f.activity.count()).toBe(3);
  f.append();
  expect(f.activity.count()).toBe(1);
  expect(new AssistantActivity(() => f.manager).count()).toBe(1);
});

it.each(["foreground", "background", "shutdown"] as const)(
  "runs the installed native subagent and observes its real lifecycle (%s)",
  async (scenario) => {
    const background = scenario !== "foreground";
    const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const { fauxProvider, fauxAssistantMessage, fauxToolCall } =
      await import("@earendil-works/pi-ai");
    const { createResearchSession } =
      await import("../support/research-session.js");
    const { bindRuntime, withRuntimeScope } =
      await import("../../src/delegation/runtime-bridge.js");
    const { mergeConfig } = await import("../../src/config/index.js");
    const root = await mkdtemp(join(tmpdir(), "evo-native-activity-"));
    const agentDir = join(root, "agent");
    await mkdir(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let dispatched = false,
      helperRequests = 0,
      finalMessages = 0;
    let helperStarted!: () => void,
      helperAborted = false;
    const started = new Promise<void>((resolve) => {
      helperStarted = resolve;
    });
    fake.setResponses(
      Array.from({ length: 20 }, () => async (context, options) => {
        if (
          getCurrentSystemPrompt(context.messages)?.includes(
            "You are a delegated agent.",
          )
        ) {
          helperRequests++;
          helperStarted();
          if (scenario === "shutdown")
            await new Promise<void>((resolve) => {
              const stopped = () => {
                helperAborted = true;
                resolve();
              };
              if (options?.signal?.aborted) stopped();
              else
                options?.signal?.addEventListener("abort", stopped, {
                  once: true,
                });
            });
          return fauxAssistantMessage("NATIVE_ACTIVITY_EVIDENCE");
        }
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            fauxToolCall("subagent", {
              agent: "delegate",
              task: "Return a short inspection result.",
              context: "fresh",
              model: "faux/test",
              async: background,
            }),
            { stopReason: "toolUse" },
          );
        }
        finalMessages++;
        return fauxAssistantMessage("Native helper result acknowledged.");
      }),
    );
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    if (background) await installChildModel(agentDir, fake.provider);
    const scope = "native-activity-" + root;
    const unbind = bindRuntime(scope, {
      queryTools: [],
    });
    let handle: Awaited<ReturnType<typeof createResearchSession>> | undefined;
    const activity = new AssistantActivity(() => handle?.manager);
    const config = mergeConfig().effective;
    config.roles.worker = { model: "faux/test", thinkingLevel: "off" };
    try {
      handle = await withRuntimeScope(scope, () =>
        createResearchSession({
          role: "worker",
          cwd: root,
          configRoot: root,
          agentDir,
          config,
          initialPrompt: "Delegate source inspection.",
          modelRuntime: runtime,
          activity,
        }),
      );
      const prompting = handle.session.prompt(
        "Begin the delegated inspection.",
      );
      if (scenario === "shutdown") {
        await started;
        expect(helperRequests).toBe(1);
        await handle.dispose();
        await prompting;
        expect(helperAborted).toBe(true);
        return;
      }
      await prompting;
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !activity.ready(handle.session.isIdle))
        await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        helperRequests,
        JSON.stringify(
          handle.session.messages
            .filter((message) => message.role === "toolResult")
            .map((message) => message.content),
        ),
      ).toBe(1);
      expect(finalMessages).toBeGreaterThan(0);
      expect(activity.ready(handle.session.isIdle)).toBe(true);
      if (background) {
        const notifications = handle.manager
          .getBranch()
          .filter(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === "subagent-notify",
          );
        expect(notifications).toHaveLength(1);
        expect(
          (notifications[0] as { details?: unknown }).details,
        ).toMatchObject({ evoresearch_delivery_token: expect.any(String) });
        expect(new AssistantActivity(() => handle?.manager).count()).toBe(0);
      }
    } finally {
      await handle?.dispose();
      unbind();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

it("closing one role does not terminate another role's foreground helper", async () => {
  const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } =
    await import("@earendil-works/pi-ai");
  const { createResearchSession } =
    await import("../support/research-session.js");
  const { bindRuntime, withRuntimeScope } =
    await import("../../src/delegation/runtime-bridge.js");
  const { mergeConfig } = await import("../../src/config/index.js");
  const root = await mkdtemp(join(tmpdir(), "evo-role-child-isolation-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  let markStarted!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let dispatched = false,
    childAborted = false,
    childFinished = false;
  fake.setResponses(
    Array.from({ length: 12 }, () => async (context, options) => {
      if (
        getCurrentSystemPrompt(context.messages)?.includes(
          "You are a delegated agent.",
        )
      ) {
        const interrupted = () => {
          childAborted = true;
          release();
        };
        options?.signal?.addEventListener("abort", interrupted, { once: true });
        markStarted();
        await released;
        options?.signal?.removeEventListener("abort", interrupted);
        childFinished = true;
        return fauxAssistantMessage("The second role's helper completed.");
      }
      if (!dispatched) {
        dispatched = true;
        return fauxAssistantMessage(
          fauxToolCall("subagent", {
            agent: "delegate",
            task: "Inspect this role's files.",
            model: "faux/test",
            context: "fresh",
            async: false,
          }),
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Inspection finished.");
    }),
  );
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const config = mergeConfig().effective;
  config.roles.worker = { model: "faux/test", thinkingLevel: "off" };
  const scopes = [root + "-one", root + "-two"];
  const cleanups = scopes.map((scope) =>
    bindRuntime(scope, { queryTools: [] }),
  );
  const sessions: Awaited<ReturnType<typeof createResearchSession>>[] = [];
  let prompting: Promise<unknown> | undefined;
  try {
    for (const scope of scopes)
      sessions.push(
        await withRuntimeScope(scope, () =>
          createResearchSession({
            role: "worker",
            cwd: root,
            configRoot: root,
            agentDir,
            config,
            initialPrompt: "Inspect local source files.",
            modelRuntime: runtime,
          }),
        ),
      );
    prompting = sessions[1]!.session.prompt("Delegate source inspection.");
    await started;
    await sessions[0]!.dispose();
    expect(childAborted).toBe(false);
    expect(childFinished).toBe(false);
    release();
    await prompting;
    expect(childFinished).toBe(true);
    expect(childAborted).toBe(false);
  } finally {
    release();
    await prompting?.catch(() => {});
    await Promise.all(sessions.map((session) => session.dispose()));
    for (const cleanup of cleanups) cleanup();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

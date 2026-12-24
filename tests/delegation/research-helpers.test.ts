import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, expect } from "vitest";
import { Type } from "typebox";
import {
  createAssistantMessageEventStream,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createBackgroundExtension } from "../../src/background/extension.js";
import { subagentContext } from "../../src/roles/prompts.js";
import { researchFixture } from "../support/research.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { LLMQueue } from "../../src/llm/queue.js";
import { LLMRequestHandler } from "../../src/llm/request.js";
import { createResearchSession } from "../../src/pi/session.js";
import { reference } from "../../src/pi/session-records.js";
import { setImmediate } from "node:timers/promises";
import { readSessionRecords } from "../../src/pi/session-reader.js";
import { sessionUsage } from "../../src/pi/usage.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import {
  useContextDirectories,
  contextConfig,
  createContextRuntime,
  createContextSource,
} from "../support/pi-context.js";

const directory = useContextDirectories();
const fakeModel = () =>
  fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 65536, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
function tool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: name }],
      details: {},
    }),
  };
}

it.each([
  ["researcher", "research-explorer"],
  ["researcher", "fork"],
  ["reviewer", "fork"],
  ["reviewer", "general"],
  ["worker", "general"],
  ["worker", "fork"],
] as const)(
  "scopes %s %s tools, schedules model requests and counts only new helper usage",
  async (role, agent_type) => {
    const cwd = directory();
    const agentDir = join(cwd, "agent");
    const fake = fakeModel();
    let childTools: string[] = [];
    let childMessages: string[] = [];
    let childSystem = "";
    const research = researchFixture(cwd);
    research.research_instructions.file_path = join(cwd, "task.md");
    research.research_specification.file_path = join(cwd, "metrics.json");
    const constraints = subagentContext(role, research);
    fake.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("subagent_spawn", {
            agent_type,
            task: "Review the results",
            description: "Review results",
          }),
          fauxToolCall("subagent_wait", { wait: 5 }),
        ],
        { stopReason: "toolUse" },
      ),
      (ctx) => {
        childTools = getCurrentTools(ctx.messages)?.map((t) => t.name) ?? [];
        childMessages = ctx.messages
          .filter((m) => m.role === "user")
          .map(({ content }) =>
            typeof content === "string"
              ? content
              : content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(""),
          );
        childSystem = getCurrentSystemPrompt(ctx.messages);
        return fauxAssistantMessage("Inspection complete");
      },
      fauxAssistantMessage("Acknowledged"),
    ]);
    const activity = new AssistantActivity();
    const queries =
      role === "worker"
        ? []
        : [
            tool("list_workers"),
            tool("get_worker"),
            tool("get_result_frontier"),
            tool("custom_write"),
          ];
    const unbind = bindRuntime(cwd, { queryTools: queries });
    const requests: number[] = [];
    const queue = new LLMQueue(1);
    const scheduler = new LLMRequestHandler(queue.openSource(role), 30000);
    try {
      const runtime = await createContextRuntime(agentDir, fake.provider);
      await writeFile(join(agentDir, "subagents.json"), '{"maxDepth":1}');
      const handle = await withRuntimeScope(cwd, () =>
        createResearchSession({
          role,
          cwd,
          configRoot: cwd,
          agentDir,
          config: contextConfig,
          modelRuntime: runtime,
          initialPrompt: "Parent sentinel",
          subagentContext: constraints,
          activity,
          customTools: [
            ...queries,
            tool(
              {
                researcher: "launch_worker",
                reviewer: "approve_review",
                worker: "complete_worker",
              }[role],
            ),
          ],
          wrapModelStream: (native, order = 0) =>
            scheduler.wrapStream((...args) => {
              requests.push(order);
              return native(...args);
            }, order),
        }),
      );
      try {
        await handle.promptWhenReady(handle.initialPrompt);
        expect(JSON.stringify(handle.session.messages)).toContain(
          "Inspection complete",
        );
        for (const name of [
          "list_workers",
          "get_worker",
          "get_result_frontier",
        ])
          expect(childTools.includes(name)).toBe(role !== "worker");
        expect(childTools).not.toContain("subagent_spawn");
        expect(childTools).not.toContain("complete_worker");
        expect(childTools).not.toContain("launch_worker");
        expect(childTools).not.toContain("approve_review");
        if (role === "reviewer") {
          for (const name of ["write", "edit", "custom_write"])
            expect(childTools).not.toContain(name);
        }
        const fork = agent_type === "fork";
        expect(childMessages.join("\n").includes("Parent sentinel")).toBe(fork);
        const task = childMessages.at(-1)!;
        const context = task.split("</subagent_context>")[0];
        expect(context).toContain("<subagent_context>");
        expect(context).toContain("Parent ID:");
        expect(childSystem).not.toContain(constraints);
        if (fork) {
          expect(task).not.toContain(constraints);
        } else {
          expect(context).toContain(constraints);
          expect(context).toContain(
            {
              researcher: "worktrees/, logs/, supervisor.log",
              reviewer: "Treat the current worktree as read-only.",
              worker: "task.md, metrics.json",
            }[role],
          );
        }
        expect(requests).toEqual([0, 1, 0]);
        expect(queue.counts()).toEqual({ active: 0, queued: 0 });
        expect(activity.count()).toBe(0);
        const own = sessionUsage(
          handle.manager.getSessionId(),
          handle.manager.getEntries(),
        );
        expect(own.helpers).toHaveLength(1);
        const child = await readSessionRecords(own.helpers[0]!);
        const helper = sessionUsage(child.sessionId, child.entries);
        expect(helper.usage.total_tokens).toBeGreaterThan(0);
        const result = await new ResearchUsageReader().read([
          handle.manager.getSessionFile()!,
        ]);
        expect(result.incomplete).toBe(false);
        expect(result.total_tokens).toBe(
          own.usage.total_tokens + helper.usage.total_tokens,
        );
      } finally {
        await handle.dispose();
      }
    } finally {
      unbind();
    }
  },
);

it("rejects a cwd argument before starting a subagent", async () => {
  const cwd = directory(),
    agentDir = join(cwd, "agent");
  const fake = fakeModel();
  fake.setResponses([
    fauxAssistantMessage(
      fauxToolCall("subagent_spawn", {
        cwd: "..",
        description: "Check",
        task: "Inspect code",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Acknowledged"),
  ]);
  const handle = await createResearchSession({
    role: "worker",
    cwd,
    configRoot: cwd,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Test permissions",
  });
  try {
    await handle.promptWhenReady(handle.initialPrompt);
    expect(JSON.stringify(handle.session.messages)).toContain(
      "cwd: unknown field",
    );
    expect(
      sessionUsage(handle.manager.getSessionId(), handle.manager.getEntries())
        .helpers,
    ).toEqual([]);
  } finally {
    await handle.dispose();
  }
});

it("wakes an idle role once through Pi's message queue after asynchronous completion", async () => {
  const cwd = directory(),
    agentDir = join(cwd, "agent");
  const fake = fakeModel();
  fake.setResponses([
    fauxAssistantMessage(
      fauxToolCall("subagent_spawn", {
        description: "Check",
        task: "Inspect code",
      }),
      { stopReason: "toolUse" },
    ),
    ...Array.from(
      { length: 3 },
      () => (ctx: { messages: readonly unknown[] }) => {
        const content = JSON.stringify(ctx.messages);
        return fauxAssistantMessage(
          content.includes("<subagent_context>")
            ? "Inspection complete"
            : content.includes("Inspection complete")
              ? "Acknowledged"
              : "Waiting",
        );
      },
    ),
  ]);
  const activity = new AssistantActivity();
  const handle = await createResearchSession({
    role: "worker",
    cwd,
    configRoot: cwd,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Test delivery",
    activity,
  });
  try {
    await handle.promptWhenReady(handle.initialPrompt);
    await expect
      .poll(() => handle.session.getLastAssistantText())
      .toBe("Acknowledged");
    await handle.session.waitForIdle();
    expect(activity.count()).toBe(0);
    const entries = handle.manager
      .getEntries()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "subagent.completion",
      );
    expect(entries).toHaveLength(1);
  } finally {
    await handle.dispose();
  }
});

it("holds a restored helper completion until the Supervisor starts the role's first prompt", async () => {
  const cwd = directory();
  const agentDir = join(cwd, "agent");
  // Simulate a process exit after persisting the completion in the helper
  // transcript but before the role received it.
  const parent = createContextSource(cwd);
  const child = SessionManager.create(
    cwd,
    parent.getSessionFile()!.replace(/\.jsonl$/, ""),
  );
  const info = {
    id: "child1",
    parent_id: "parent",
    session_id: child.getSessionId(),
    session_file: child.getSessionFile(),
    status: "idle",
  };
  parent.appendCustomEntry("subagent.child", {
    owner: parent.getSessionId(),
    info,
  });
  child.appendMessage(fauxAssistantMessage("Recovered"));
  child.appendCustomEntry("subagent.pending", {
    owner: info.session_id,
    delivery: {
      id: "saved",
      from: info.id,
      to: info.parent_id,
      kind: "completion",
      content: "Recovered",
    },
  });

  const fake = fakeModel();
  fake.setResponses([
    fauxAssistantMessage("Resumed"),
    fauxAssistantMessage("Acknowledged"),
  ]);
  const activity = new AssistantActivity();
  const options = {
    role: "researcher" as const,
    cwd,
    configRoot: cwd,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Resume",
    activity,
  };
  const handle = await createResearchSession({
    ...options,
    sessionRef: reference(parent),
  });
  try {
    await setImmediate();
    expect(fake.state.callCount).toBe(0);
    expect(activity.count()).toBe(1);
    await handle.promptWhenReady(handle.initialPrompt);
    await expect
      .poll(() => handle.session.getLastAssistantText())
      .toBe("Acknowledged");
    await handle.session.waitForIdle();
    expect(activity.count()).toBe(0);
    expect(
      handle.manager
        .getBranch()
        .filter(
          (e) =>
            e.type === "custom_message" &&
            e.customType === "subagent.completion",
        ),
    ).toHaveLength(1);
  } finally {
    await handle.dispose();
  }
  const restored = await createResearchSession({
    ...options,
    sessionRef: handle.sessionRef(),
  });
  try {
    expect(activity.count()).toBe(0);
  } finally {
    await restored.dispose();
  }
});

it("a helper waits for its own background command but cannot run formal experiments", async () => {
  const cwd = directory();
  const agentDir = join(cwd, "agent");
  const root = join(cwd, "jobs");
  const fake = fakeModel();
  let schema: unknown;
  let transcript = "";
  fake.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("subagent_spawn", {
          description: "Check",
          task: "Check the code",
        }),
        fauxToolCall("subagent_wait", { wait: 10 }),
      ],
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      schema = getCurrentTools(ctx.messages)?.find(
        (t) => t.name === "background_bash",
      )?.parameters;
      return fauxAssistantMessage(
        fauxToolCall("background_bash", {
          command: "while [ ! -f ready ]; do sleep 0.05; done; printf complete",
          wait: 0,
          timeout: 8,
        }),
        { stopReason: "toolUse" },
      );
    },
    async () => {
      await writeFile(join(cwd, "ready"), "");
      return fauxAssistantMessage("Waiting for command");
    },
    (ctx) => {
      transcript = JSON.stringify(ctx.messages);
      return fauxAssistantMessage("Command complete");
    },
    fauxAssistantMessage("Acknowledged"),
  ]);
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const unbind = bindRuntime(cwd, {
    queryTools: [],
    background: () => createBackgroundExtension({ root }).extension,
  });
  try {
    const handle = await withRuntimeScope(cwd, () =>
      createResearchSession({
        role: "worker",
        cwd,
        configRoot: cwd,
        agentDir,
        config: contextConfig,
        modelRuntime: runtime,
        initialPrompt: "Check code",
        extensionFactories: [
          createBackgroundExtension({
            root,
            evaluation: async () => {
              throw new Error("Only the Worker can run experiments");
            },
          }).extension,
        ],
      }),
    );
    try {
      await handle.promptWhenReady(handle.initialPrompt);
      expect(
        handle.session.getToolDefinition("background_bash")?.parameters,
      ).toHaveProperty("properties.evaluation");
      expect(schema).toHaveProperty("properties.command");
      expect(schema).not.toHaveProperty("properties.evaluation");
      expect(transcript).toContain("Status: succeeded");
      expect(JSON.stringify(handle.session.messages)).toContain(
        "Command complete",
      );
      expect(handle.session.getLastAssistantText()).toBe("Acknowledged");
    } finally {
      await handle.dispose();
    }
  } finally {
    unbind();
  }
}, 15000);

it("returns an active helper's model request slot on role shutdown", async () => {
  const cwd = directory();
  const agentDir = join(cwd, "agent");
  const fake = fakeModel();
  fake.setResponses([
    fauxAssistantMessage(
      fauxToolCall("subagent_spawn", {
        task: "Inspect changes",
        description: "Inspect",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Waiting"),
  ]);
  const queue = new LLMQueue(2);
  const scheduler = new LLMRequestHandler(queue.openSource(), 30000);
  const handle = await createResearchSession({
    role: "worker",
    cwd,
    configRoot: cwd,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Inspect changes",
    wrapModelStream: (native) =>
      scheduler.wrapStream((model, ctx, opts) => {
        if (!JSON.stringify(ctx.messages).includes("<subagent_context>"))
          return native(model, ctx, opts);
        const stream = createAssistantMessageEventStream();
        opts?.signal?.addEventListener(
          "abort",
          () =>
            stream.end(
              fauxAssistantMessage("Cancelled", { stopReason: "aborted" }),
            ),
          { once: true },
        );
        return stream;
      }),
  });
  try {
    await handle.promptWhenReady(handle.initialPrompt);
    await expect.poll(() => queue.counts()).toEqual({ active: 1, queued: 0 });
  } finally {
    await handle.dispose();
  }
  expect(queue.counts()).toEqual({ active: 0, queued: 0 });
});

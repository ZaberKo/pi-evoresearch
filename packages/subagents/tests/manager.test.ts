import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall as call,
} from "@earendil-works/pi-ai";
import { prepare } from "../src/child.js";
import { createSubagentExtension } from "../src/index.js";
import { Manager } from "../src/manager.js";
import { registerTools } from "../src/tools.js";
import type {
  ChildInput,
  Sender,
  SubagentOptions,
} from "../src/runtime-types.js";
import {
  createContextRuntime,
  useContextDirectories,
} from "./fixtures/runtime.js";

const temp = useContextDirectories("subagent-sdk-");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

async function fixture(persist = true, standalone = false) {
  const cwd = temp();
  const skill = join(cwd, "investigate", "SKILL.md");
  mkdirSync(join(cwd, "investigate"));
  writeFileSync(
    skill,
    "---\nname: investigate\ndescription: Investigate the current repository.\n---\nInvestigate.",
  );
  const fake = fauxProvider({
    provider: "local",
    models: [{ id: "model", contextWindow: 65000 }],
    tokensPerSecond: Infinity,
  });
  const modelRuntime = await createContextRuntime(cwd, fake.provider);
  const settingsManager = SettingsManager.inMemory();
  const sessions: ChildInput[] = [];
  async function session(
    manager: SessionManager,
    extension: ExtensionFactory,
    input?: ChildInput,
  ) {
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      extensionFactories: [extension],
      additionalSkillPaths: [skill],
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await resourceLoader.reload();
    return (
      await createAgentSession({
        cwd,
        agentDir: cwd,
        sessionManager: manager,
        settingsManager,
        modelRuntime,
        resourceLoader,
        model: fake.getModel(),
        tools: input?.tools,
      })
    ).session;
  }
  let root!: Sender, manager!: Manager;
  const extension =
    (options: SubagentOptions): ExtensionFactory =>
    (pi) => {
      let self: string;
      registerTools(
        pi,
        () => ({ manager, self }),
        () => root?.definitions ?? [],
      );
      pi.on("session_start", (_, ctx) => {
        const sender: Sender = {
          pi,
          ctx,
          options,
          settings: { maxDepth: 2, maxSubagents: 2 },
          definitions: [
            {
              name: "general",
              systemPrompt: "Instructions",
              description: "Default",
            },
            {
              name: "inspect",
              systemPrompt: "Inspect code",
              description: "Read only",
              disallowedTools: ["edit", "write"],
            },
          ],
          extension,
        };
        if (options.child) {
          self = options.child.id;
          options.child.manager.attach(sender, self);
        } else {
          root = sender;
          manager = new Manager(sender);
          self = manager.rootId;
        }
      });
      pi.on("agent_settled", () => manager.flush());
      pi.on("message_end", () => manager.flush());
    };
  const log = persist
    ? SessionManager.create(cwd, join(cwd, "sessions"))
    : SessionManager.inMemory(cwd);
  log.appendMessage({
    role: "user",
    content: "root-only context",
    timestamp: Date.now(),
  });
  log.appendMessage(reply("ready"));
  const parent = await session(
    log,
    extension(
      standalone
        ? { agentDir: cwd }
        : {
            async createChild(input) {
              sessions.push(input);
              return session(input.manager, input.extensionFactory, input);
            },
          },
    ),
  );
  await parent.bindExtensions({});
  cleanup.push(async () => {
    await manager.close();
    await parent.abort();
    parent.dispose();
  });
  return {
    manager,
    root,
    log,
    parent,
    sessions,
    fake,
    spawn: (name = "general") =>
      manager.spawn(manager.rootId, {
        agent_type: name,
        description: "Example",
        task: "inspect changes",
      }),
  };
}

it("returns compact receipts and keeps task descriptions available on lookup", async () => {
  const { parent, root, manager, fake } = await fixture();
  const ctx = { ...root.ctx, tools: [], executeTool: vi.fn() };
  const invoke = (name: string, args: Record<string, unknown>) =>
    parent
      .getToolDefinition(name)!
      .execute("test", args, undefined, undefined, ctx);
  expect((await invoke("subagent_status", {})).content).toEqual([
    { type: "text", text: "[]" },
  ]);
  const result = 'Found **two** writes.\nCheck "cache.ts".';
  fake.setResponses([reply(result)]);
  const description = "Inspect cache";
  const receipt = await invoke("subagent_spawn", {
    description,
    task: "inspect",
  });
  const { id } = manager.all()[0]!;
  const status = { id, status: "running" };
  expect(receipt.content).toEqual([
    { type: "text", text: JSON.stringify(status) },
  ]);
  expect(receipt.details).toMatchObject({
    id,
    description,
    agent_type: "general",
  });
  expect((await invoke("subagent_wait", { wait: 0 })).content).toEqual([
    { type: "text", text: JSON.stringify([status]) },
  ]);
  expect((await invoke("subagent_status", { id })).content).toEqual([
    {
      type: "text",
      text: `ID: ${id}\nAgent type: general\nStatus: running\nDescription: Inspect cache`,
    },
  ]);
  manager.detach();
  await vi.waitFor(() => expect(manager.all()[0]?.result).toBe(result));
  const summary = { id, status: "idle", agent_type: "general", description };
  expect((await invoke("subagent_status", {})).content).toEqual([
    { type: "text", text: JSON.stringify([summary]) },
  ]);
  expect((await invoke("subagent_status", { id })).content).toEqual([
    {
      type: "text",
      text: `ID: ${id}
Agent type: general
Status: idle
Description: Inspect cache
Result:
<result>
${result}
</result>`,
    },
  ]);
});

it("uses independent child sessions and redelivers a pending result only to the original root on recovery", async () => {
  const { manager, root, log, parent, fake, spawn, sessions } = await fixture();
  fake.setResponses([reply("done"), reply("root acknowledged")]);
  const info = spawn("inspect");
  manager.detach();
  await vi.waitFor(() =>
    expect(manager.status(manager.rootId, info.id)[0]?.result).toBe("done"),
  );
  expect(info.id).toMatch(/^[a-z0-9]{6}$/);
  expect(sessions[0]?.tools).toContain("bash");
  expect(sessions[0]?.tools).not.toContain("edit");
  expect(sessions[0]?.appendSystemPrompt).toBe("Inspect code");
  expect(JSON.stringify(manager.entries(info.id))).not.toContain(
    "root-only context",
  );
  expect(manager.count()).toBe(1);
  expect(fake.state.callCount).toBe(1);
  manager.attach(root);
  manager.flush();
  await vi.waitFor(() => expect(manager.count()).toBe(0));
  await parent.waitForIdle();
  expect(
    log.getBranch().filter((e) => e.type === "custom_message"),
  ).toHaveLength(1);
  const loaded = new Manager(root);
  expect(loaded.count()).toBe(0);
  expect(loaded.rootId).toBe(manager.rootId);
  expect(loaded.all()[0]).toMatchObject({
    id: info.id,
    creation_order: 1,
    status: "idle",
    result: "done",
  });
  await loaded.close();
});

it.each([true, false])(
  "fork keeps native history, accepts later follow-ups in the same session and never steers (%s)",
  async (persist) => {
    const { manager, spawn, root, sessions, fake } = await fixture(persist);
    let release!: () => void;
    const barrier = new Promise<void>((done) => {
      release = done;
    });
    fake.setResponses([
      async () => {
        await barrier;
        return reply("first");
      },
      reply("second"),
      reply("parent received"),
      reply("third"),
    ]);
    const child = spawn("fork");
    manager.detach();
    expect(sessions[0]?.systemPrompt).toBeTruthy();
    await vi.waitFor(() => expect(fake.state.callCount).toBe(1));
    manager.attach(root);
    await manager.send(manager.rootId, child.id, "additional context");
    manager.detach();
    release();
    await vi.waitFor(() => expect(manager.all()[0]?.result).toBe("second"));
    const history = JSON.stringify(manager.entries(child.id));
    expect(history).toContain("root-only context");
    expect(history.indexOf("first")).toBeLessThan(
      history.lastIndexOf("additional context"),
    );
    manager.attach(root);
    await manager.send(manager.rootId, child.id, "more");
    manager.detach();
    await vi.waitFor(() => expect(manager.all()[0]?.result).toBe("third"));
    expect(manager.all()[0]?.session_id).toBe(child.session_id);
    expect(sessions[1]?.manager.getSessionId()).toBe(child.session_id);
    expect(sessions[0]?.creationOrder).toBe(1);
    expect(sessions[1]?.creationOrder).toBe(1);
  },
);

it("limits the entire tree, rejects sibling messages and stops a subtree without affecting another child", async () => {
  const { manager, fake, spawn } = await fixture();
  fake.setResponses([reply("one"), reply("two"), reply("root")]);
  const a = spawn(),
    b = spawn();
  expect(() => spawn()).toThrow("maxSubagents: 2");
  await expect(manager.send(manager.rootId, "foobar", "no")).rejects.toThrow(
    "direct",
  );
  manager.detach();
  await manager.stop(manager.rootId, a.id, "tool");
  await vi.waitFor(() =>
    expect(manager.all().map((a) => a.status)).toEqual(["stopped", "idle"]),
  );
  expect(manager.status(manager.rootId, b.id)[0]?.id).toBe(b.id);
});

it.each([
  ["tool", "user"],
  ["user", "tool"],
  ["user", "user"],
  ["tool", "tool"],
] as const)(
  "stops once during input preparation (%s then %s)",
  async (first, second) => {
    const { manager, root, spawn, fake } = await fixture();
    const create = root.options.createChild!;
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
      enter = done;
    });
    const barrier = new Promise<void>((done) => {
      release = done;
    });
    let releaseNested!: () => void;
    const nestedBarrier = new Promise<void>((done) => {
      releaseNested = done;
    });
    root.options.createChild = async (input) => {
      if (input.creationOrder === 2) await nestedBarrier;
      return create({
        ...input,
        extensionFactory: async (pi) => {
          pi.on("input", async () => {
            enter();
            await barrier;
          });
          await input.extensionFactory(pi);
        },
      });
    };
    fake.setResponses([reply("must never run")]);
    const child = spawn();
    await entered;
    const nested = manager.spawn(child.id, {
      task: "Inspect",
      description: "Nested",
    });
    manager.detach();
    const stopping = manager.stop(manager.rootId, child.id, first);
    const overlapping = manager.stop(manager.rootId, child.id, second);
    const active = manager.count();
    release();
    // The nested session finishes after its parent has left the running set.
    try {
      await vi.waitFor(() =>
        expect(manager.liveLeaf(child.id)).toBeUndefined(),
      );
    } finally {
      releaseNested();
    }
    await Promise.all([stopping, overlapping]);
    expect(active).toBe(2);
    expect(manager.all().map((a) => a.status)).toEqual(["stopped", "stopped"]);
    expect(fake.state.callCount).toBe(0);
    const expected = first === "user" && second === "user" ? 1 : 0;
    expect(manager.count()).toBe(expected);
    expect(new Manager(root).count()).toBe(expected);
    expect(JSON.stringify(manager.entries(nested.id))).not.toContain(
      "subagent.pending",
    );
  },
);

it("keeps task titles on one line in completion messages", async () => {
  const { manager, fake, log } = await fixture();
  fake.setResponses([reply("done"), reply("noted")]);
  const child = manager.spawn(manager.rootId, {
    description: "Review the\n  cache key ",
    task: "inspect changes",
  });
  expect(child.description).toBe("Review the cache key");
  await vi.waitFor(() =>
    expect(JSON.stringify(log.getBranch())).toContain(
      `Subagent ${child.id} finished.\\nReview the cache key\\ndone`,
    ),
  );
});

it("tells subagents who receives their reply and how a fork relates to its conversation", async () => {
  const { manager, spawn, fake } = await fixture();
  fake.setResponses([reply("one"), reply("two"), reply("root"), reply("root")]);
  const children = [spawn(), spawn("fork")];
  manager.detach();
  await vi.waitFor(() => expect(manager.count()).toBe(2));
  await vi.waitFor(() =>
    expect(manager.all().every((a) => a.status === "idle")).toBe(true),
  );
  const [named, fork] = children.map(({ id }) =>
    JSON.stringify(manager.entries(id)),
  );
  for (const text of [named, fork])
    expect(text).toContain("automatically sent to your parent");
  expect(named).not.toContain("preceding conversation");
  expect(fork).toContain("The preceding conversation belongs to your parent.");
});

it("reports a missing final response in the completion and the status", async () => {
  const { manager, spawn, fake, log } = await fixture();
  fake.setResponses([reply(""), reply("noted")]);
  const child = spawn();
  await vi.waitFor(() =>
    expect(JSON.stringify(log.getBranch())).toContain(
      `Subagent ${child.id} finished.\\nExample\\nNo final response was returned.`,
    ),
  );
  expect(manager.status(manager.rootId, child.id)[0]!.result).toBe(
    "No final response was returned.",
  );
});

it("explains how to correct rejected subagent requests", async () => {
  const { manager, root, spawn, fake } = await fixture();
  expect(() => spawn("explore")).toThrow(
    "Unknown subagent type: explore. Available types: general, inspect, fork.",
  );
  expect(() => prepare(root, { model: "missing" })).toThrow(
    "Unknown model: local/missing. Specify provider/model",
  );
  expect(() => manager.status(manager.rootId, "foobar")).toThrow(
    "Not a direct subagent: foobar. Call subagent_status",
  );
  fake.setResponses([reply("one"), reply("two"), reply("root"), reply("root")]);
  const a = spawn(),
    b = spawn();
  await expect(manager.send(a.id, b.id, "hello")).rejects.toThrow(
    `your parent (${manager.rootId}) or your direct subagents`,
  );
  await expect(manager.send(manager.rootId, "foobar", "no")).rejects.toThrow(
    "exchanged with your direct subagents",
  );
  root.settings.maxDepth = 0;
  expect(() => spawn()).toThrow("depth limit reached (maxDepth: 0)");
});

it.each(["general", "fork"])(
  "omits spawn from %s at the depth limit, including follow-ups",
  async (type) => {
    const { manager, fake, root, spawn, sessions } = await fixture();
    root.extension = createSubagentExtension;
    root.settings.maxDepth = 1;
    const registered: string[][] = [];
    const create = root.options.createChild!;
    root.options.createChild = async (input) => {
      const session = await create(input);
      registered.push(session.getAllTools().map((t) => t.name));
      return session;
    };
    fake.setResponses([
      reply("done"),
      reply("parent received"),
      reply("done again"),
    ]);
    const child = spawn(type);
    manager.detach();
    await vi.waitFor(() => expect(manager.all()[0]?.result).toBe("done"));
    manager.attach(root);
    await manager.send(manager.rootId, child.id, "continue");
    manager.detach();
    await vi.waitFor(() => expect(manager.all()[0]?.result).toBe("done again"));
    expect(registered).toHaveLength(2);
    for (const tools of [...registered, ...sessions.map((s) => s.tools)]) {
      expect(tools).not.toContain("subagent_spawn");
      expect(tools).toContain("send_message");
    }
  },
);

it("drains a nested result before returning the outer completion", async () => {
  const { manager, spawn, fake, root } = await fixture();
  root.options.taskContext = "Keep shared files unchanged.";
  fake.setResponses([
    reply(
      call("subagent_spawn", { description: "inner", task: "investigate" }),
      { stopReason: "toolUse" },
    ),
    reply("started"),
    reply("inner result"),
    reply("outer final"),
  ]);
  const outer = spawn();
  manager.detach();
  await vi.waitFor(() => expect(manager.all()[0]?.result).toBe("outer final"));
  const children = manager.status(outer.id);
  expect(children).toHaveLength(1);
  expect(outer.creation_order).toBe(1);
  expect(children[0]!.creation_order).toBe(2);
  for (const id of [outer.id, children[0]!.id])
    expect(JSON.stringify(manager.entries(id))).toContain(
      root.options.taskContext,
    );
  expect(
    manager.entries(outer.id).filter((e) => e.type === "custom_message"),
  ).toHaveLength(1);
  expect(manager.count()).toBe(1);
});

it("inherits a Pi-registered provider when no host child factory is supplied", async () => {
  const { manager, spawn, fake } = await fixture(true, true);
  let context = "";
  fake.setResponses([
    (messages) => {
      context = JSON.stringify(messages);
      return reply("native provider");
    },
  ]);
  spawn();
  manager.detach();
  await vi.waitFor(
    () => expect(manager.all()[0]?.result).toBe("native provider"),
    { timeout: 5000 },
  );
  expect(context).toContain("Investigate the current repository.");
});

it("answers send_message waits with a single tool result instead of a second prompt", async () => {
  const { manager, spawn, root, fake } = await fixture();
  fake.setResponses([
    reply(
      call("send_message", {
        id: manager.rootId,
        message: "Which directory?",
        wait: 5,
      }),
      { stopReason: "toolUse" },
    ),
    reply("received answer"),
  ]);
  const child = spawn();
  const question = await manager.wait(manager.rootId, [child.id], 2);
  expect(question?.content).toContain("Which directory?");
  await manager.send(manager.rootId, child.id, "src");
  manager.detach();
  await vi.waitFor(() =>
    expect(manager.all()[0]?.result).toBe("received answer"),
  );
  expect(manager.entries(child.id)).toContainEqual(
    expect.objectContaining({
      type: "message",
      message: expect.objectContaining({
        role: "toolResult",
        toolName: "send_message",
        content: [{ type: "text", text: expect.stringContaining("src") }],
      }),
    }),
  );
  expect(
    manager.entries(child.id).filter((e) => e.type === "custom_message"),
  ).toHaveLength(0);
  expect(
    root.ctx.sessionManager
      .getBranch()
      .some((e) => e.type === "custom_message"),
  ).toBe(false);
});

it.each([
  [true, "general"],
  [true, "fork"],
  [false, "general"],
  [false, "fork"],
] as const)(
  "retains tasks on startup failure and retry (persist: %s, type: %s)",
  async (persist, agentType) => {
    const { manager, spawn, root, fake } = await fixture(persist);
    const factory = root.options.createChild;
    root.options.createChild = async () => {
      throw new Error("temporary startup error");
    };
    const child = spawn(agentType);
    manager.detach();
    await vi.waitFor(() =>
      expect(manager.all()[0]).toMatchObject({
        status: "failed",
        result: "temporary startup error",
      }),
    );
    expect(JSON.stringify(manager.entries(child.id))).toContain(
      "inspect changes",
    );
    fake.setResponses([reply("root acknowledges"), reply("resumed")]);
    root.options.createChild = factory;
    manager.attach(root);
    await manager.send(manager.rootId, child.id, "try again");
    manager.detach();
    await vi.waitFor(() =>
      expect(manager.all()[0]).toMatchObject({
        status: "idle",
        result: "resumed",
      }),
    );
  },
);

it.each(["send_message", "subagent_wait"])(
  "rejects null wait before Pi can drop it for %s",
  async (name) => {
    const { parent, fake } = await fixture();
    fake.setResponses([
      reply(
        call(
          name,
          name === "send_message"
            ? { id: "abc123", message: "test", wait: null }
            : { wait: null },
        ),
        { stopReason: "toolUse" },
      ),
      reply("done"),
    ]);
    await parent.prompt("Check wait");
    const result = parent.messages.find((m) => m.role === "toolResult");
    expect(JSON.stringify(result)).toContain("wait must be a finite");
  },
);

it("uses agent defaults for omitted and null effort, then falls back to the parent", async () => {
  const { root } = await fixture();
  expect(prepare(root, { effort: null }).thinkingLevel).toBe(
    root.pi.getThinkingLevel(),
  );
  root.definitions[0]!.effort = "high";
  expect(prepare(root, {}).thinkingLevel).toBe("high");
  expect(prepare(root, { effort: null }).thinkingLevel).toBe("high");
  expect(prepare(root, { effort: "low" }).thinkingLevel).toBe("low");
});

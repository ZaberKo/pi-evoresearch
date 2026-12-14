import { installChildModel } from "../support/child-model.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import { sessionUsage } from "../../src/pi/usage.js";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createResearchSession } from "../support/research-session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import { guardExtension, roleGuard } from "../../src/runner/guards.js";
import type { Research } from "../../src/protocol/index.js";
import { fileURLToPath } from "node:url";
import {
  contextConfig as config,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it.each([false, true])(
  "the native research-explorer uses OAuth and receives research queries (async=%s)",
  async (background) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "fixture-oauth",
      models: [{ id: "test", contextWindow: 200000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const provider = { ...fake.provider, auth: openaiProvider().auth };
    const access = "fixture-chatgpt-oauth";
    writeFileSync(
      join(agentDir, "auth.json"),
      JSON.stringify({
        "fixture-oauth": {
          type: "oauth",
          access,
          refresh: "fixture-refresh-token",
          expires: Date.now() + 60 * 60 * 1000,
        },
      }),
    );
    await installChildModel(agentDir, provider, true);
    let scheduled = 0,
      authenticatedChildCalls = 0;
    let dispatched = false,
      queryCalls = 0;
    const childTools = new Set<string>();
    const childPrompts: string[] = [];
    const childContexts: string[] = [];
    fake.setResponses(
      Array.from({ length: 20 }, () => (context, options) => {
        if (
          (getCurrentSystemPrompt(context.messages) ?? "").includes(
            "You answer one investigation question for the Researcher",
          )
        ) {
          if (options?.apiKey === access) authenticatedChildCalls++;
          childPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
          childContexts.push(JSON.stringify(context.messages));
          for (const tool of getCurrentTools(context.messages) ?? [])
            childTools.add(tool.name);
          if (
            !context.messages.some((message) => message.role === "toolResult")
          )
            return fauxAssistantMessage(fauxToolCall("get_worker", {}), {
              stopReason: "toolUse",
            });
          return fauxAssistantMessage(
            "Evidence from the owning research was inspected.",
          );
        }
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            fauxToolCall("subagent", {
              agent: "research-explorer",
              task: "Read earlier experiment evidence with get_worker.",
              model: "fixture-oauth/test",
              async: background,
            }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Research investigation acknowledged.");
      }),
    );
    const unbind = bindRuntime("subagent-probe", {
      queryTools: ["list_workers", "get_worker", "get_result_frontier"].map(
        (name) => ({
          name,
          label: name,
          description: "Read-only research evidence",
          parameters: Type.Object({}),
          execute: async () => {
            queryCalls++;
            return {
              content: [
                { type: "text" as const, text: "research-owned-evidence" },
              ],
              details: {},
            };
          },
        }),
      ),
    });
    const runtime = await createContextRuntime(agentDir, provider);
    let manager: SessionManager | undefined;
    const activity = new AssistantActivity(() => manager);
    const handle = await withRuntimeScope("subagent-probe", () =>
      createResearchSession({
        role: "researcher",
        cwd: root,
        configRoot: root,
        agentDir,
        config: {
          ...config,
          roles: {
            ...config.roles,
            researcher: { model: "fixture-oauth/test" },
          },
        },
        wrapModelStream:
          (native) =>
          (...args) => {
            expect(getCurrentSystemPrompt(args[1].messages)).not.toContain(
              "You answer one investigation question for the Researcher",
            );
            scheduled++;
            return native(...args);
          },
        initialPrompt: "PRIVATE_OWNER_HISTORY",
        modelRuntime: runtime,
        activity,
      }),
    );
    manager = handle.manager;
    try {
      await handle.session.prompt("Delegate this evidence investigation.");
      await expect.poll(() => queryCalls, { timeout: 20000 }).toBe(1);
      await expect
        .poll(() => activity.ready(handle.session.isIdle), { timeout: 20000 })
        .toBe(true);
      await handle.session.waitForIdle();
      const ownUsage = sessionUsage(
        handle.manager.getSessionId(),
        handle.manager.getEntries(),
      );
      expect(ownUsage.helpers.length).toBeGreaterThan(0);
      const total = await new ResearchUsageReader().read([], [handle.manager]);
      expect(total.incomplete).toBe(false);
      expect(total.total_tokens).toBeGreaterThan(ownUsage.usage.total_tokens);
      expect(scheduled).toBeGreaterThan(0);
      expect(authenticatedChildCalls).toBe(2);
      for (const name of [
        "read",
        "bash",
        "list_workers",
        "get_worker",
        "get_result_frontier",
      ])
        expect(childTools).toContain(name);
      for (const name of ["grep", "find", "ls"])
        expect(childTools).not.toContain(name);
      expect(
        childPrompts.every((prompt) => !prompt.includes("## Research context")),
      ).toBe(true);
      expect(
        childContexts.every(
          (history) => !history.includes("PRIVATE_OWNER_HISTORY"),
        ),
      ).toBe(true);
      expect(
        childContexts.some((history) =>
          history.includes("research-owned-evidence"),
        ),
      ).toBe(true);
      if (background)
        expect(
          handle.manager
            .getBranch()
            .some(
              (entry) =>
                entry.type === "custom_message" &&
                entry.customType === "subagent-notify",
            ),
        ).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  },
  30000,
);

it("passes a fail-closed role guard to a separately discovered child extension", async () => {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  mkdirSync(join(root, ".pi"));
  const extension = fileURLToPath(
    new URL("../../src/delegation/runtime-bridge.ts", import.meta.url),
  );
  writeFileSync(
    join(root, ".pi", "settings.json"),
    JSON.stringify({ extensions: [extension] }),
  );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([
    fauxAssistantMessage(
      fauxToolCall("write", {
        path: join(root, "forbidden.txt"),
        content: "should never be written",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Permission respected."),
  ]);
  let guardCalls = 0;
  const unbind = bindRuntime("guard-probe", {
    queryTools: [],
    guard: async () => {
      guardCalls++;
      throw new Error("Reviewer is read only");
    },
  });
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const loader = new DefaultResourceLoader({ cwd: root, agentDir });
  await withRuntimeScope("guard-probe", () => loader.reload());
  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    modelRuntime: runtime,
    model: fake.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
  });
  await session.bindExtensions({});
  try {
    await session.prompt("Attempt a guarded write");
    expect(guardCalls).toBe(1);
    expect(() => readFileSync(join(root, "forbidden.txt"))).toThrow();
    expect(JSON.stringify(session.messages)).toContain(
      "Research scope guard failed",
    );
  } finally {
    await session.abort();
    await session.extensionRunner?.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
    unbind();
  }
});

it.each(["worker", "reviewer"] as const)(
  "runs a native background %s workflow and receives its durable notification",
  async (role) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let childCalls = 0,
      childTools: string[] = [],
      dispatched = false;
    fake.setResponses(
      Array.from({ length: 20 }, () => (context) => {
        if (
          (getCurrentSystemPrompt(context.messages) ?? "").includes(
            "You are a delegated agent.",
          )
        ) {
          childCalls++;
          childTools =
            getCurrentTools(context.messages)?.map(({ name }) => name) ?? [];
          return fauxAssistantMessage("Workflow evidence inspected.");
        }
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            [
              {
                type: "text",
                text: '```js workflow\nreturn await runs.run("inspect", {agent:"delegate",task:"READ_WORKFLOW_EVIDENCE",model:"faux/test"});\n```',
              },
              fauxToolCall("subagent", {
                workflow: true,
                async: true,
                mission: false,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Workflow completion acknowledged.");
      }),
    );
    await installChildModel(agentDir, fake.provider);
    const scope = role + "-workflow-probe";
    let manager: SessionManager | undefined;
    const activity = new AssistantActivity(() => manager);
    const guard = roleGuard(role, {} as Research, undefined, {
      ownerSessionId: () => manager?.getSessionId() ?? null,
      waitToolName: () => activity.waitToolName,
    });
    const unbind = bindRuntime(scope, {
      queryTools: [],
      guard,
    });
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const handle = await withRuntimeScope(scope, () =>
      createResearchSession({
        role,
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "START_WORKFLOW_TEST",
        modelRuntime: runtime,
        activity,
        extensionFactories: [guardExtension(guard)],
      }),
    );
    manager = handle.manager;
    try {
      expect(
        handle.session.getAllTools().some((tool) => tool.name === "subagent"),
      ).toBe(true);
      await handle.session.prompt("START_WORKFLOW_TEST");
      await expect.poll(() => childCalls, { timeout: 20000 }).toBe(1);
      expect(childTools).toContain("read");
      if (role === "reviewer") {
        expect(childTools).not.toContain("edit");
        expect(childTools).not.toContain("write");
      }
      await expect
        .poll(() => activity.ready(handle.session.isIdle), { timeout: 20000 })
        .toBe(true);
      await handle.session.waitForIdle();
      const entries = handle.manager.getBranch();
      const started = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolName === "subagent",
      );
      expect(JSON.stringify(started)).toContain("asyncId");
      expect(
        entries.some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-notify",
        ),
      ).toBe(true);
      expect(
        entries.some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "evoresearch-helper-receipt",
        ),
      ).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  },
  30000,
);

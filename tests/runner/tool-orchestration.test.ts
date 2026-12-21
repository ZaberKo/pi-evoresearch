import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { roleTools } from "../../src/runner/tools.js";
import {
  researchToolUsage,
  usageScopeType,
  helperSessionType,
  sessionUsage,
} from "../../src/pi/usage.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";

const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);
const tokens = (input: number) => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
async function setup(
  tools: ToolDefinition[],
  responses: AssistantMessage[],
  waitToolName: string | null = null,
) {
  const root = mkdtempSync(join(tmpdir(), "evo-tool-orchestration-"));
  roots.push(root);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses(responses);
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(root, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => researchToolUsage(pi, () => waitToolName),
      (pi) => {
        for (const tool of tools) pi.registerTool(tool);
      },
    ],
  });
  await loader.reload();
  const manager = SessionManager.create(root, root);
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    modelRuntime: runtime,
    model: fake.getModel(),
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager: manager,
    tools: tools.map((tool) => tool.name),
  });
  await session.bindExtensions({});
  return { session, manager, root };
}

it.each([
  [
    "researcher",
    "launch_worker",
    {
      parent_worker_id: null,
      assignment: "Try a smaller model",
      description: "Reduce size",
    },
  ],
  ["researcher", "refresh_researcher", { handoff: "Findings" }],
  ["worker", "complete_worker", { status: "abandoned", report: "Findings" }],
  ["reviewer", "approve_review", {}],
  ["reviewer", "request_changes", {}],
] as const)(
  "%s %s rejects nested calls but remains directly callable",
  async (role, name, args) => {
    const definition = roleTools({ role } as Parameters<
      typeof roleTools
    >[0]).find((tool) => tool.name === name)!;
    let calls = 0;
    let rejected = false;
    const { session } = await setup(
      [
        {
          ...definition,
          async execute() {
            calls++;
            return { content: [], details: {} };
          },
        },
        {
          name: "wrapper",
          label: "Wrapper",
          description: "Probe nested calls",
          parameters: Type.Object({}),
          async execute(_id, _args, _signal, _update, ctx) {
            const outcome = await ctx.executeTool(name, args);
            rejected = outcome.isError;
            expect(calls).toBe(0);
            return outcome.result;
          },
        },
      ],
      [
        fauxAssistantMessage([fauxToolCall("wrapper", {})]),
        fauxAssistantMessage([fauxToolCall(name, args)]),
        fauxAssistantMessage("Done"),
      ],
    );
    try {
      await session.prompt("Probe exposure");
      expect(rejected).toBe(true);
      expect(calls).toBe(1);
    } finally {
      session.dispose();
    }
  },
);

it("counts tool-owned usage while excluding direct and deeply nested helper aggregates after reopening", async () => {
  const tool = (
    name: string,
    execute: ToolDefinition["execute"],
  ): ToolDefinition => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute,
  });
  const helperResult = async () => ({
    content: [],
    details: {},
    usage: tokens(110),
  });
  const { session, manager, root } = await setup(
    [
      tool("subagent", helperResult),
      tool("subagent_workflow", helperResult),
      tool("subagent_resume", helperResult),
      tool("subagent_wait", helperResult),
      tool("bg_wait", async () => ({
        content: [],
        details: {},
        usage: tokens(7),
        isError: true,
      })),
      tool("middle", async (_id, _args, _signal, _update, ctx) => {
        await ctx.executeTool("subagent", {});
        await ctx.executeTool("subagent_workflow", {});
        await ctx.executeTool("subagent_resume", {});
        return { content: [], details: {} };
      }),
      tool("wrapper", async (_id, _args, _signal, _update, ctx) => {
        await Promise.all([
          ctx.executeTool("middle", {}),
          ctx.executeTool("bg_wait", {}),
        ]);
        return { content: [], details: {}, usage: tokens(3) };
      }),
    ],
    [
      fauxAssistantMessage([fauxToolCall("wrapper", {})]),
      fauxAssistantMessage([fauxToolCall("subagent_wait", {})]),
      fauxAssistantMessage("Done"),
    ],
    "subagent_wait",
  );
  const helper = SessionManager.create(root, root);
  helper.appendCustomEntry(usageScopeType, {
    session_id: helper.getSessionId(),
  });
  helper.appendMessage({
    ...fauxAssistantMessage("Helper output"),
    usage: tokens(110),
  });
  manager.appendCustomEntry(helperSessionType, {
    file_path: helper.getSessionFile(),
  });
  try {
    await session.prompt("Count calls");
    const assistantTokens = sessionUsage(
      manager.getSessionId(),
      manager
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "custom" ||
            (entry.type === "message" && entry.message.role === "assistant"),
        ),
    ).usage.total_tokens;
    expect(
      sessionUsage(manager.getSessionId(), manager.getEntries()).usage,
    ).toMatchObject({ total_tokens: assistantTokens + 10, incomplete: false });
    expect(
      await new ResearchUsageReader().read([manager.getSessionFile()!]),
    ).toMatchObject({ total_tokens: assistantTokens + 120, incomplete: false });
  } finally {
    session.dispose();
  }
});

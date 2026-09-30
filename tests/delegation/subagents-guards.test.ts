import { expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createResearchSession } from "../support/research-session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { existsSync } from "node:fs";
import {
  type ExtensionContext,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { Research } from "../../src/protocol/index.js";
import { roleGuard } from "../../src/runner/guards.js";
import {
  contextConfig as config,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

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
      return fauxAssistantMessage("Only recorded evidence will be inspected.");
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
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

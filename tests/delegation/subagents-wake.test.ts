import { installChildModel } from "../support/child-model.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import {
  contextConfig,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";
import { createResearchSession } from "../support/research-session.js";
import { deferred } from "../support/supervisor.js";

const directory = useContextDirectories();

it("retains parent prompt sections and tools when headless helper results continue the parent", async () => {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(join(root, "wake.txt"), "Parent follow-up check.");
  const childRelease = deferred<void>();
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 200000, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  let dispatched = false;
  const wokenRequests: { prompt: string; tools: string[]; messages: string }[] =
    [];
  fake.setResponses(
    Array.from({ length: 20 }, () => (context) => {
      const prompt = getCurrentSystemPrompt(context.messages) ?? "";
      if (
        prompt.includes(
          "You answer one investigation question for the Researcher",
        )
      ) {
        if (!context.messages.some((message) => message.role === "toolResult"))
          return fauxAssistantMessage(fauxToolCall("get_worker", {}), {
            stopReason: "toolUse",
          });
        return fauxAssistantMessage("CHILD_WOKE_PARENT");
      }
      if (!dispatched) {
        dispatched = true;
        return fauxAssistantMessage(
          fauxToolCall("subagent", {
            agent: "research-explorer",
            task: "Inspect the Worker with get_worker.",
            model: "faux/test",
            async: true,
          }),
          { stopReason: "toolUse" },
        );
      }
      if (JSON.stringify(context.messages).includes("CHILD_WOKE_PARENT")) {
        wokenRequests.push({
          prompt,
          messages: JSON.stringify(context.messages),
          tools:
            getCurrentTools(context.messages)?.map((tool) => tool.name) ?? [],
        });
        if (wokenRequests.length === 1)
          return fauxAssistantMessage(
            fauxToolCall("read", { path: join(root, "wake.txt") }),
            {
              stopReason: "toolUse",
            },
          );
      }
      childRelease.resolve();
      return fauxAssistantMessage("Parent turn complete.");
    }),
  );
  await installChildModel(agentDir, fake.provider);
  const unbind = bindRuntime("parent-wake-probe", {
    queryTools: ["list_workers", "get_worker", "get_result_frontier"].map(
      (name) => ({
        name,
        label: name,
        description: "Read-only research query",
        parameters: Type.Object({}),
        execute: async () => {
          if (name === "get_worker") await childRelease.promise;
          return {
            content: [{ type: "text" as const, text: "Query complete." }],
            details: {},
          };
        },
      }),
    ),
  });
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const handle = await withRuntimeScope("parent-wake-probe", () =>
    createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config: contextConfig,
      initialPrompt: "Delegate the investigation.",
      modelRuntime: runtime,
      extensionFactories: [
        (pi) => {
          pi.on("before_agent_start", (event) => ({
            systemPrompt: event.systemPrompt + "\nPARENT_EXTENSION_PROMPT",
          }));
        },
      ],
    }),
  );
  try {
    await handle.session.prompt(handle.initialPrompt);
    await expect.poll(() => wokenRequests.length, { timeout: 20000 }).toBe(2);
    await handle.session.waitForIdle();
    for (const request of wokenRequests) {
      expect(request.prompt).toContain("PARENT_EXTENSION_PROMPT");
      expect(request.prompt).toContain("<skills>");
      expect(request.prompt).toContain("<name>council-mode</name>");
      expect(request.tools).toContain("read");
      expect(request.tools).toContain("subagent");
      expect(request.messages).toContain("<pi_subagents_notice");
    }
    expect(wokenRequests[1]!.prompt).toBe(wokenRequests[0]!.prompt);
    const notices = handle.manager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "subagent-notify",
      );
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).not.toContain("<pi_subagents_notice");
    expect(
      handle.manager
        .getBranch()
        .filter(
          (entry) => entry.type === "message" && entry.message.role === "user",
        ),
    ).toHaveLength(1);
  } finally {
    childRelease.resolve();
    await handle.dispose();
    unbind();
  }
}, 30000);

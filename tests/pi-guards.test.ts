import { getCurrentTools } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  ModelRuntime,
  type ExtensionContext,
  type ToolCallEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Research, TaskSpec, Worker } from "../src/protocol/index.js";
import { roleGuard } from "../src/runner/guards.js";
import { researchBash } from "../src/runner/shell.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../src/delegation/runtime-bridge.js";
import { createResearchSession } from "./support/research-session.js";
import { DEFAULT_CONFIG } from "../src/config/index.js";
import { Store } from "../src/store/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("Worker edit boundaries", () => {
  it("protects research state and ancestor records while leaving candidate paths to the Reviewer", async () => {
    const root = mkdtempSync(join(tmpdir(), "evoresearch-guards-"));
    roots.push(root);
    const own = "evo-abcdefghijkl",
      ancestor = "evo-bcdefghijklm";
    mkdirSync(join(root, own));
    mkdirSync(join(root, ancestor));
    mkdirSync(join(root, ".evoresearch"));
    const research = { ...researchFixtureDocuments({}) } as Research;
    const worker = {
      worktree_path: root,
      experiment_path: resolve(root, own),
      status: "running",
    } as Worker;
    const ctx = {
      cwd: root,
      sessionManager: { getSessionId: () => "owner" },
    } as unknown as ExtensionContext;
    const guard = roleGuard("worker", research, worker);
    const edit = (path: string) =>
      guard(
        {
          toolName: "write",
          toolCallId: path,
          input: { path, content: "record" },
        } as ToolCallEvent,
        ctx,
      );
    expect(await edit(own + "/report.md")).toBeUndefined();
    expect(await edit("anything/else.py")).toBeUndefined();
    expect(await edit(".evoresearch/state.json")).toMatchObject({
      block: true,
      reason: expect.stringContaining("Research state"),
    });
    expect(await edit(ancestor + "/report.md")).toMatchObject({
      block: true,
      reason: expect.stringContaining("Ancestor records"),
    });
  });
});

describe("explicit bash evaluation authority", () => {
  const research = { ...researchFixtureDocuments({}) } as Research;
  const worker = { status: "running" } as Worker;
  const ctx = (sessionId = "owner") =>
    ({
      cwd: tmpdir(),
      sessionManager: { getSessionId: () => sessionId },
    }) as unknown as ExtensionContext;
  const bash = (command: string, evaluation?: boolean) =>
    ({
      type: "tool_call",
      toolName: "bash",
      toolCallId: "shell",
      input: { command, evaluation },
    }) as ToolCallEvent;

  it("allows only the owning Worker to declare an evaluation", async () => {
    const owner = { ownerSessionId: () => "owner" };
    const guard = roleGuard("worker", research, worker, owner);
    expect(
      await guard(bash("printf custom-command", true), ctx()),
    ).toBeUndefined();
    expect(
      await guard(bash("printf custom-command", true), ctx("helper")),
    ).toMatchObject({
      block: true,
      reason: expect.stringContaining("owning Worker"),
    });
    expect(
      await roleGuard(
        "researcher",
        research,
        undefined,
        owner,
      )(bash("printf custom-command", true), ctx()),
    ).toMatchObject({ block: true });
    const reviewer = roleGuard("reviewer", research, undefined, owner);
    expect(
      await reviewer(bash("printf custom-command", true), ctx()),
    ).toMatchObject({ block: true });
  });

  it("lets the Reviewer run ordinary shell inspection but never edit or run experiments", async () => {
    const guard = roleGuard("reviewer", research, undefined, {
      ownerSessionId: () => "owner",
    });
    expect(await guard(bash("git diff --stat"), ctx())).toBeUndefined();
    expect(
      await guard(bash("python -m pytest -q"), ctx("helper")),
    ).toBeUndefined();
    expect(await guard(bash("printf experiment", true), ctx())).toMatchObject({
      block: true,
      reason: expect.stringContaining("owning Worker"),
    });
    for (const toolName of ["write", "edit", "request_review", "launch_worker"])
      expect(
        await guard(
          {
            type: "tool_call",
            toolName,
            toolCallId: toolName,
            input: { path: "x.py", content: "" },
          } as ToolCallEvent,
          ctx(),
        ),
      ).toMatchObject({
        block: true,
        reason: expect.stringContaining("Reviewer cannot edit"),
      });
  });

  it("waits for helpers before evaluation while leaving ordinary bash available", async () => {
    const guard = roleGuard("worker", research, worker, {
      ownerSessionId: () => "owner",
      activeHelpers: () => 1,
    });
    expect(await guard(bash("printf experiment", true), ctx())).toMatchObject({
      block: true,
      reason: expect.stringContaining("Wait for assistants"),
    });
    expect(await guard(bash("printf experiment"), ctx())).toBeUndefined();
    expect(
      await guard(bash("printf experiment", false), ctx("helper")),
    ).toBeUndefined();
  });

  it("does not infer authority from command equality or shell comments", async () => {
    const guard = roleGuard("researcher", research, undefined);
    expect(await guard(bash("printf experiment"), ctx())).toBeUndefined();
    expect(
      await guard(bash("# evoresearch: full\nprintf experiment"), ctx()),
    ).toBeUndefined();
  });

  it("keeps the Worker evaluation schema while native helpers receive ordinary bash and the role guard", async () => {
    const root = mkdtempSync(join(tmpdir(), "evo-bash-helper-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    mkdirSync(join(root, ".pi"));
    writeFileSync(
      join(root, ".pi", "settings.json"),
      JSON.stringify({
        extensions: [
          fileURLToPath(
            new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
          ),
        ],
      }),
    );
    const store = new Store(join(root, "state.db"));
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let owner: string | null = null,
      helperHasEvaluation = true,
      denied = false,
      ordinaryExecutions = 0;
    const ordinaryBash = createBashToolDefinition(root, {
      operations: {
        async exec(_command, _cwd, options) {
          ordinaryExecutions++;
          options.onData(Buffer.from("ordinary inspection"));
          return { exitCode: 0 };
        },
      },
    });
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("subagent", {
          task: "Inspect source with bash",
          agent: "scout",
          model: "faux/test",
          async: false,
        }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        const schema = getCurrentTools(context.messages)?.find(
          (tool) => tool.name === "bash",
        )?.parameters as { properties?: { evaluation?: unknown } } | undefined;
        helperHasEvaluation = !!schema?.properties?.evaluation;
        // Even an extra undeclared argument must not grant helper authority.
        return fauxAssistantMessage(
          fauxToolCall("bash", {
            command: "printf experiment",
            evaluation: true,
          }),
          { stopReason: "toolUse" },
        );
      },
      (context) => {
        denied = context.messages.some(
          (message) =>
            message.role === "toolResult" &&
            message.isError &&
            JSON.stringify(message.content).includes("owning Worker"),
        );
        return fauxAssistantMessage(
          fauxToolCall("bash", {
            command: "printf source-inspection",
          }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("Source inspected."),
      fauxAssistantMessage("Helper finished."),
    ]);
    const unbind = bindRuntime("worker-bash-helper", {
      providers: [fake.provider],
      queryTools: [ordinaryBash as unknown as ToolDefinition],
      guard: roleGuard("worker", research, worker, {
        ownerSessionId: () => owner,
      }),
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const handle = await withRuntimeScope("worker-bash-helper", () =>
      createResearchSession({
        role: "worker",
        cwd: root,
        configRoot: root,
        agentDir,
        config: {
          ...DEFAULT_CONFIG,
          roles: {
            ...DEFAULT_CONFIG.roles,
            worker: { model: "faux/test", thinking: "off" },
          },
        },
        task: {} as TaskSpec,
        initialPrompt: "Implement the assignment",
        modelRuntime: runtime,
        customTools: [
          researchBash(
            store,
            "research",
            {
              ...worker,
              worktree_path: root,
            },
            { role: "worker", worker_id: "worker", token: "token" },
          ) as unknown as ToolDefinition,
        ],
      }),
    );
    owner = handle.manager.getSessionId();
    try {
      expect(
        handle.session.getToolDefinition("bash")?.parameters,
      ).toMatchObject({
        properties: { evaluation: { type: "boolean" } },
      });
      await handle.session.prompt("Delegate source inspection.");
      expect(helperHasEvaluation).toBe(false);
      expect(denied).toBe(true);
      expect(ordinaryExecutions).toBe(1);
      expect(fake.state.callCount).toBe(5);
    } finally {
      await handle.dispose();
      unbind();
      store.close();
    }
  });
});

it.each(["list_completed_workers", "get_worker", "get_result_frontier"])(
  "Worker and its helpers cannot call %s",
  async (toolName) => {
    const guard = roleGuard("worker", {} as Research, undefined, {
      ownerSessionId: () => "worker",
    });
    for (const sessionId of ["worker", "helper"]) {
      const response = await guard(
        {
          type: "tool_call",
          toolName,
          toolCallId: "query",
          input: { worker_id: "self" },
        } as ToolCallEvent,
        {
          sessionManager: { getSessionId: () => sessionId },
        } as unknown as ExtensionContext,
      );
      expect(response).toMatchObject({ block: true });
    }
  },
);

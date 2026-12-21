import { getCurrentTools } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  createWriteToolDefinition,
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
import type { Research, Worker } from "../../src/protocol/index.js";
import { roleGuard } from "../../src/runner/guards.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { createResearchSession } from "../support/research-session.js";
import { DEFAULT_CONFIG } from "../../src/config/index.js";
import { Store } from "../../src/store/index.js";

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

describe("explicit background evaluation authority", () => {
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
      toolName: evaluation === true ? "background_bash" : "bash",
      toolCallId: "shell",
      input: { command, ...(evaluation === true ? { evaluation } : {}) },
    }) as ToolCallEvent;

  it.each([true, false, null])(
    "rejects evaluation=%s on ordinary bash instead of silently executing it",
    async (evaluation) => {
      const guard = roleGuard("worker", research, worker, {
        ownerSessionId: () => "owner",
      });
      expect(
        await guard(
          {
            ...bash("evaluate"),
            input: { command: "evaluate", evaluation },
          } as ToolCallEvent,
          ctx(),
        ),
      ).toMatchObject({
        block: true,
        reason: expect.stringContaining("bash does not accept evaluation"),
      });
    },
  );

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
        reason: expect.stringContaining("Reviewer cannot use this tool"),
      });
  });

  it("waits for helpers before evaluation while leaving ordinary bash available", async () => {
    const guard = roleGuard("worker", research, worker, {
      ownerSessionId: () => "owner",
      activeHelpers: () => 1,
    });
    expect(await guard(bash("printf experiment", true), ctx())).toMatchObject({
      block: true,
      reason: expect.stringContaining("Wait for subagents"),
    });
    expect(await guard(bash("printf experiment"), ctx())).toBeUndefined();
    expect(
      await guard(bash("printf experiment", false), ctx("helper")),
    ).toBeUndefined();
  });

  it.each(["reviewing", "completed", "cancelling"] as const)(
    "explains the actual restriction for a %s Worker without suggesting experiment tools",
    async (status) => {
      const guard = roleGuard("worker", research, { ...worker, status });
      const result = await guard(bash("command"), ctx());
      expect(result?.reason).toContain(
        status === "reviewing" ? "frozen for review" : status,
      );
      expect(result?.reason).not.toContain("bash_job");
    },
  );

  it.each([
    ["running", "Use bash"],
    ["reviewing", "frozen for review"],
    ["evaluating", "frozen for an experiment"],
  ] as const)(
    "blocks unmanaged PowerShell calls in a %s Worker and its helpers",
    async (status, reason) => {
      const guard = roleGuard(
        "worker",
        research,
        { ...worker, status },
        { ownerSessionId: () => "owner" },
      );
      const call = {
        ...bash("command"),
        toolName: "powershell",
      } as ToolCallEvent;
      for (const session of [ctx(), ctx("helper")])
        expect(await guard(call, session)).toMatchObject({
          block: true,
          reason: expect.stringContaining(reason),
        });
    },
  );

  it("freezes a queued background evaluation while preserving status and stop access", async () => {
    const guard = roleGuard("worker", research, worker, {
      ownerSessionId: () => "owner",
      pendingEvaluation: () => true,
      activeBackgroundJobs: () => 1,
    });
    for (const toolName of [
      "bash",
      "powershell",
      "background_bash",
      "write",
      "edit",
      "subagent",
      "subagent_workflow",
      "subagent_resume",
      "subagent_steer",
    ])
      expect(
        await guard({ ...bash("command"), toolName } as ToolCallEvent, ctx()),
      ).toMatchObject({
        block: true,
        reason: expect.stringContaining("frozen"),
      });
    for (const toolName of ["request_review", "complete_worker"])
      expect(
        await guard({ ...bash("command"), toolName } as ToolCallEvent, ctx()),
      ).toMatchObject({
        block: true,
        reason: expect.stringContaining("background tasks"),
      });
    expect(
      await guard(
        {
          ...bash("command"),
          toolName: "bash_job",
          input: { action: "stop", job_id: "job" },
        } as ToolCallEvent,
        ctx(),
      ),
    ).toBeUndefined();
  });

  it("allows Reviewer background inspection but rejects its formal evaluation flag", async () => {
    const guard = roleGuard("reviewer", research, worker, {
      ownerSessionId: () => "owner",
    });
    expect(
      await guard(
        { ...bash("git diff"), toolName: "background_bash" } as ToolCallEvent,
        ctx(),
      ),
    ).toBeUndefined();
    expect(
      await guard(
        {
          ...bash("evaluate", true),
          toolName: "background_bash",
        } as ToolCallEvent,
        ctx(),
      ),
    ).toMatchObject({ block: true });
  });

  it("requires delivery of finished jobs before starting a formal experiment", async () => {
    let pending = true;
    const guard = roleGuard("worker", research, worker, {
      activeBackgroundJobs: () => 0,
      pendingBackgroundResults: () => pending,
    });
    expect(await guard(bash("evaluate", true), ctx())).toMatchObject({
      block: true,
      reason: expect.stringContaining("collect the final status"),
    });
    pending = false;
    expect(await guard(bash("evaluate", true), ctx())).toBeUndefined();
  });
  it("keeps a completed but undelivered shell result from being lost during refresh", async () => {
    let pending = true;
    const guard = roleGuard("researcher", research, undefined, {
      pendingBackgroundResults: () => pending,
    });
    const refresh = {
      ...bash("unused"),
      toolName: "refresh_researcher",
      input: { handoff: "Continue" },
    } as ToolCallEvent;
    expect(await guard(refresh, ctx())).toMatchObject({
      block: true,
      reason: expect.stringContaining(
        "Before calling refresh_researcher, collect the final status of all background tasks.",
      ),
    });
    expect(
      await guard(
        {
          ...bash("unused"),
          toolName: "bash_job",
          input: { action: "get", job_id: "job" },
        } as ToolCallEvent,
        ctx(),
      ),
    ).toBeUndefined();
    pending = false;
    expect(await guard(refresh, ctx())).toBeUndefined();
  });

  it("does not infer authority from command equality or shell comments", async () => {
    const guard = roleGuard("researcher", research, undefined);
    expect(await guard(bash("printf experiment"), ctx())).toBeUndefined();
    expect(
      await guard(bash("# evoresearch: full\nprintf experiment"), ctx()),
    ).toBeUndefined();
  });

  it("keeps Worker and helper bash native and rejects undeclared evaluation arguments", async () => {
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
            new URL("../../src/delegation/runtime-bridge.ts", import.meta.url),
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
            worker: { model: "faux/test", thinkingLevel: "off" },
          },
        },
        initialPrompt: "Implement the assignment",
        modelRuntime: runtime,
        customTools: [ordinaryBash as unknown as ToolDefinition],
      }),
    );
    owner = handle.manager.getSessionId();
    try {
      expect(
        handle.session.getToolDefinition("bash")?.parameters,
      ).not.toHaveProperty("properties.evaluation");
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

it.each(["list_workers", "get_worker", "get_result_frontier"])(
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

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s permits native helper coordination for itself and nested coordinators",
  async (role) => {
    const guard = roleGuard(role, {} as Research, undefined, {
      ownerSessionId: () => "owner",
      waitToolName: () => "bg_wait",
    });
    for (const sessionId of ["owner", "helper"])
      for (const toolName of [
        "subagent_agents",
        "subagent_status",
        "subagent_resume",
        "subagent_workflow",
        "subagent_steer",
        "subagent_stop",
        "subagent_reply",
        "subagents_enable",
        "bg_wait",
        "contact_supervisor",
        "subagent_supervisor",
        "web_enable",
      ])
        expect(
          await guard(
            {
              type: "tool_call",
              toolName,
              toolCallId: toolName,
              input: {},
            } as ToolCallEvent,
            {
              sessionManager: { getSessionId: () => sessionId },
            } as unknown as ExtensionContext,
          ),
        ).toBeUndefined();
  },
);

it("keeps structured helper results separate from the Reviewer's own decision tools", async () => {
  const guard = roleGuard("reviewer", {} as Research, undefined, {
    ownerSessionId: () => "owner",
  });
  const call = {
    type: "tool_call",
    toolName: "structured_output",
    toolCallId: "result",
    input: { value: { inspected: true } },
  } as ToolCallEvent;
  const context = (sessionId: string) =>
    ({
      sessionManager: { getSessionId: () => sessionId },
    }) as unknown as ExtensionContext;
  expect(await guard(call, context("helper"))).toBeUndefined();
  expect(await guard(call, context("owner"))).toMatchObject({ block: true });
  expect(
    await guard({ ...call, toolName: "approve_review" }, context("helper")),
  ).toMatchObject({
    block: true,
    reason: expect.stringContaining(
      "reserved for the supervising research role",
    ),
  });
});

it("allows only read-only nested workflow launch checks for Reviewer", async () => {
  const guard = roleGuard("reviewer", {} as Research, undefined);
  const ctx = {} as ExtensionContext;
  const input = { workflowRunId: "workflow", key: "inspect" };
  const launch: ToolCallEvent = {
    type: "tool_call",
    toolName: "subagent_launch",
    toolCallId: "launch",
    input,
  };
  expect(await guard(launch, ctx)).toMatchObject({ block: true });
  const nested = { ...launch, parentToolCallId: "subagent" };
  expect(await guard(nested, ctx)).toBeUndefined();
  for (const write of [
    { commands: [{ command: "touch forbidden" }] },
    { output: "/tmp/forbidden.txt" },
  ])
    expect(
      await guard({ ...nested, input: { ...input, ...write } }, ctx),
    ).toMatchObject({
      block: true,
      reason: expect.stringContaining("read-only"),
    });
});

it.each([
  ["worker", "write"],
  ["reviewer", "write"],
  ["reviewer", "extension_write"],
] as const)(
  "%s rejects forbidden writes through ctx.executeTool(%s)",
  async (role, tool) => {
    const root = mkdtempSync(join(tmpdir(), "evo-nested-tools-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "nested-write-probe" }),
      ]),
      fauxAssistantMessage("The nested write was rejected."),
    ]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const worker = { worktree_path: root, status: "running" } as Worker;
    const guard = roleGuard(role, {} as Research, worker);
    const path = join(root, ".evoresearch", "forbidden.txt");
    let rejected = false;
    let nestedEvent: ToolCallEvent | undefined;
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config: {
        ...DEFAULT_CONFIG,
        roles: {
          ...DEFAULT_CONFIG.roles,
          [role]: { model: "faux/test", thinkingLevel: "off" },
        },
      },
      initialPrompt: "Probe nested tool permission checks.",
      modelRuntime: runtime,
      extensionFactories: [
        (pi) => {
          pi.registerTool({
            ...createWriteToolDefinition(root),
            name: "extension_write",
          });
          pi.on("tool_call", async (event, ctx) => {
            if (event.toolName === tool) nestedEvent = event;
            return guard(event, ctx);
          });
        },
      ],
      customTools: [
        {
          name: "bash",
          label: "Nested probe",
          description: "Probe nested tool calls without executing a shell",
          parameters: createBashToolDefinition(root).parameters,
          async execute(_id, _args, _signal, _update, ctx) {
            const outcome = await ctx.executeTool(tool, {
              path,
              content: "must not be written",
            });
            rejected = outcome.isError;
            return outcome.result;
          },
        },
      ],
    });
    try {
      await handle.session.prompt("Run the nested write probe.");
      expect(rejected).toBe(true);
      expect(existsSync(path)).toBe(false);
      // Pi rejects excluded tools before emitting tool_call. Registered
      // extension tools still reach the role guard even when nested.
      if (role === "reviewer" && tool === "write")
        expect(nestedEvent).toBeUndefined();
      else expect(nestedEvent?.parentToolCallId).toBeTruthy();
      expect(
        handle.manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.nestedCalls?.calls.some(
                (call) => call.name === tool && call.status === "error",
              ),
          ),
      ).toBe(true);
    } finally {
      await handle.dispose();
    }
  },
);

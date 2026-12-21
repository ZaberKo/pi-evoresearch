import { installChildModel } from "../support/child-model.js";
import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import { createResearchSession } from "../support/research-session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { existsSync } from "node:fs";
import {
  type ExtensionContext,
  type SessionManager,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { Research } from "../../src/protocol/index.js";
import { guardExtension, roleGuard } from "../../src/runner/guards.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import { git } from "../../src/git.js";
import {
  contextConfig as config,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s discovers deferred tools without changing role permissions",
  async (role) => {
    const root = directory();
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const declarations: string[][] = [];
    fake.setResponses([
      (context) => {
        declarations.push(getCurrentTools(context.messages).map((t) => t.name));
        return fauxAssistantMessage(
          fauxToolCall("tool_search", { query: "subagent_mission", limit: 1 }),
        );
      },
      (context) => {
        declarations.push(getCurrentTools(context.messages).map((t) => t.name));
        return fauxAssistantMessage(
          fauxToolCall("subagent_mission", { op: "list" }),
        );
      },
      fauxAssistantMessage("Done."),
    ]);
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "",
      modelRuntime: await createContextRuntime(agentDir, fake.provider),
      extensionFactories: [
        guardExtension(roleGuard(role, {} as Research, undefined)),
      ],
    });
    try {
      await handle.session.prompt("Find the mission tool and list missions.");
      const [before, after] = declarations;
      expect(before).toEqual(
        expect.arrayContaining([
          "tool_search",
          "subagent",
          "subagent_wait",
          "subagent_workflow",
          "contact_supervisor",
        ]),
      );
      expect(before).not.toContain("subagent_mission");
      expect(after).toContain("subagent_mission");
      for (const tool of ["write", "edit"])
        expect(after!.includes(tool)).toBe(role !== "reviewer");
      const results = handle.manager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "toolResult"
            ? [entry.message]
            : [],
        );
      expect(results).toMatchObject([
        { toolName: "tool_search", isError: false },
        { toolName: "subagent_mission", isError: role === "reviewer" },
      ]);
      if (role === "reviewer")
        expect(JSON.stringify(results[1]!.content)).toContain(
          "Reviewer cannot use this tool",
        );
    } finally {
      await handle.dispose();
    }
  },
);

it("lets Reviewer use the pi-subagents wait tool when another plugin owns bg_wait", async () => {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  try {
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall("subagent_wait", {})),
      fauxAssistantMessage(fauxToolCall("bg_wait", {})),
      fauxAssistantMessage("Wait tool check finished."),
    ]);
    const activity = new AssistantActivity(() => undefined);
    const guard = roleGuard("reviewer", {} as Research, undefined, {
      waitToolName: () => activity.waitToolName,
    });
    let unrelatedCalls = 0;
    const handle = await createResearchSession({
      role: "reviewer",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "",
      modelRuntime: await createContextRuntime(agentDir, fake.provider),
      activity,
      extensionFactories: [
        (pi) =>
          pi.registerTool({
            name: "bg_wait",
            label: "Another plugin's wait tool",
            description: "Wait for unrelated work.",
            parameters: Type.Object({}),
            async execute() {
              unrelatedCalls++;
              return { content: [], details: {} };
            },
          }),
        guardExtension(guard),
      ],
    });
    try {
      await handle.session.prompt("Check the available wait tools.");
      const results = handle.manager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "toolResult"
            ? [{ name: entry.message.toolName, error: entry.message.isError }]
            : [],
        );
      expect(activity.waitToolName).toBe("subagent_wait");
      expect(results).toEqual([
        { name: "subagent_wait", error: false },
        { name: "bg_wait", error: true },
      ]);
      expect(unrelatedCalls).toBe(0);
    } finally {
      await handle.dispose();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ["subagent", { options: { machine: "remote-host" } }],
  ["subagent", { worktree: true }],
  ["subagent_workflow", { name: "run-ci" }],
] as const)("leaves %s options to the plugin: %j", async (toolName, input) => {
  const guard = roleGuard("reviewer", {} as Research, undefined, {
    ownerSessionId: () => "reviewer-owner",
  });
  expect(
    await guard(
      {
        type: "tool_call",
        toolName,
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

it.each([
  { agent: "scout", structured: false },
  { agent: "scout", structured: true },
  { agent: "reviewer", structured: true },
])(
  "a Reviewer $agent helper can inspect without editing (structured=$structured)",
  async ({ agent, structured }) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    if (agent === "reviewer") {
      await git(root, ["init", "-q"]);
      await git(root, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-qm",
        "baseline",
      ]);
      writeFileSync(
        join(root, "inspected.txt"),
        "Pending file to inspect without changing it.\n",
      );
    }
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
          agent,
          model: "faux/test",
          async: false,
          context: "fresh",
          options: {
            ...(structured
              ? {
                  outputSchema: {
                    type: "object",
                    properties: { inspected: { type: "boolean" } },
                    required: ["inspected"],
                    additionalProperties: false,
                  },
                  acceptance: false,
                }
              : {}),
          },
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        agent === "reviewer"
          ? fauxToolCall("watchdog_diff", { path: "inspected.txt" })
          : fauxToolCall("bash", { command: "printf inspected" }),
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
        return fauxAssistantMessage(
          structured
            ? [
                fauxToolCall("structured_output", {
                  value: { inspected: true },
                }),
              ]
            : "Only recorded evidence will be inspected.",
        );
      },
      fauxAssistantMessage("Review helper finished."),
    ]);
    let owner: string | null = null;
    const unbind = bindRuntime("audit-review-helper", {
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
      if (structured) {
        const result = handle.manager
          .getBranch()
          .findLast(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "subagent",
          );
        expect(
          result?.type === "message" &&
            result.message.role === "toolResult" &&
            result.message.details,
        ).toMatchObject({
          results: [{ structuredOutput: { inspected: true } }],
        });
      }
    } finally {
      await handle.dispose();
      unbind();
    }
  },
);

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

it.each([false, true])(
  "Reviewer answers a native helper question and receives its result (background=%s)",
  async (background) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const agents = join(root, ".pi", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(
      join(agents, "question-probe.md"),
      [
        "---",
        "name: question-probe",
        "description: Read-only helper coordination probe",
        "tools: read, contact_supervisor",
        "systemPromptMode: replace",
        "---",
        "You are the reviewer-question-probe helper. Ask which committed file to inspect, then report the answer.",
      ].join("\n"),
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 16384, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let delegated = false,
      replied = false,
      received = false;
    let manager: SessionManager | undefined;
    fake.setResponses(
      Array.from({ length: 20 }, () => (context) => {
        if (
          getCurrentSystemPrompt(context.messages).includes(
            "reviewer-question-probe",
          )
        ) {
          const answer = context.messages.findLast(
            (message) =>
              message.role === "toolResult" &&
              message.toolName === "contact_supervisor",
          );
          if (!answer)
            return fauxAssistantMessage([
              fauxToolCall("contact_supervisor", {
                reason: "need_decision",
                message: "Which committed file should I inspect?",
              }),
            ]);
          received =
            answer.role === "toolResult" &&
            !answer.isError &&
            JSON.stringify(answer.content).includes(
              "Inspect README.md without editing.",
            );
          return fauxAssistantMessage(
            "Question resolved; read-only inspection complete.",
          );
        }
        if (!delegated) {
          delegated = true;
          return fauxAssistantMessage([
            fauxToolCall("subagent", {
              agent: "question-probe",
              task: "Ask which committed file to inspect, then report the answer.",
              async: background,
              context: "fresh",
              options: { mission: false },
            }),
          ]);
        }
        const request = manager
          ?.getBranch()
          .findLast(
            (entry) =>
              entry.type === "custom_message" &&
              entry.customType === "subagent_supervisor_request",
          );
        if (request?.type === "custom_message" && !replied) {
          const { requestId } = request.details as { requestId: string };
          replied = true;
          return fauxAssistantMessage([
            fauxToolCall("subagent_reply", {
              replyTo: requestId,
              message: "Inspect README.md without editing.",
            }),
          ]);
        }
        return fauxAssistantMessage(
          "Waiting for the helper's inspection result.",
        );
      }),
    );
    let owner: string | null = null;
    const guard = roleGuard("reviewer", {} as Research, undefined, {
      ownerSessionId: () => owner,
    });
    if (background) await installChildModel(agentDir, fake.provider);
    const scope = "reviewer-question-" + background;
    const unbind = bindRuntime(scope, {
      queryTools: [],
      guard,
    });
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const handle = await withRuntimeScope(scope, () =>
      createResearchSession({
        role: "reviewer",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "Review the committed implementation.",
        modelRuntime: runtime,
        extensionFactories: [guardExtension(guard)],
      }),
    );
    owner = handle.manager.getSessionId();
    manager = handle.manager;
    try {
      await handle.promptWhenReady("Delegate the read-only inspection.");
      await expect.poll(() => received, { timeout: 15000 }).toBe(true);
      await expect
        .poll(
          () =>
            JSON.stringify(handle.manager.getBranch()).includes(
              "Question resolved; read-only inspection complete.",
            ),
          { timeout: 15000 },
        )
        .toBe(true);
      await expect
        .poll(() => handle.session.isIdle, { timeout: 15000 })
        .toBe(true);
      expect(replied).toBe(true);
      expect(
        handle.manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolName === "subagent_reply" &&
              !entry.message.isError,
          ),
      ).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  },
);

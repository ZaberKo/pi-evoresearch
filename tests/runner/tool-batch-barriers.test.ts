import { afterEach, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  ModelRuntime,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type ToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import {
  createResearchSession,
  type ResearchSession,
} from "../support/research-session.js";
import { researchFixture, workerFixture } from "../support/research.js";
import { DEFAULT_CONFIG } from "../../src/config/index.js";
import { createBackgroundExtension } from "../../src/background/extension.js";
import type { EvaluationExecutor } from "../../src/background/jobs.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import type { Role } from "../../src/protocol/index.js";
import { guardExtension, roleGuard } from "../../src/runner/guards.js";
import { roleTools } from "../../src/runner/tools.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function batchSession(
  calls: ToolCall[],
  options: {
    role?: Role;
    followUp?: FauxResponseFactory;
    rpc?: (method: string) => Promise<unknown>;
    evaluation?: EvaluationExecutor;
    extraTools?: ToolDefinition[];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "evo-tool-barrier-"));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false } }),
  );
  const role = options.role ?? "worker";
  const research = researchFixture(root);
  const worker = {
    ...workerFixture(research),
    status: "running" as const,
    worktree_path: root,
    experiment_path: join(root, "evo-worker"),
  };
  let handle: ResearchSession | undefined;
  let closing = false;
  const background = createBackgroundExtension({
    root: join(root, "jobs"),
    evaluation: options.evaluation,
    isClosing: () => closing,
  });
  cleanups.push(async () => {
    closing = true;
    await background.close();
    await handle?.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const activity = new AssistantActivity();
  const tools = roleTools({
    role,
    worker,
    activity,
    background,
    handle: () => handle!,
    cwd: root,
    isClosing: () => closing,
    onRefresh: () => {
      closing = true;
    },
    onComplete: () => {
      closing = true;
    },
    rpc: (options.rpc ?? (async () => ({ result: {} }))) as Parameters<
      typeof roleTools
    >[0]["rpc"],
  });
  const guard = roleGuard(role, research, worker, {
    workerNow: () => worker,
    closing: () => closing,
    activeHelpers: () => activity.count(),
    pendingEvaluation: background.hasEvaluation,
    activeBackgroundJobs: background.activeCount,
    pendingBackgroundResults: background.hasWork,
  });
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([
    fauxAssistantMessage(calls, { stopReason: "toolUse" }),
    ...(options.followUp
      ? Array(5).fill(options.followUp)
      : [fauxAssistantMessage("Done")]),
  ]);
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  handle = await createResearchSession({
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
    initialPrompt: "Inspect this fixture.",
    modelRuntime: runtime,
    activity,
    customTools: [...tools, ...(options.extraTools ?? [])],
    extensionFactories: [guardExtension(guard), background.extension],
  });
  await handle.promptWhenReady("Run the tool batch.");
  const results = handle.session.messages.filter(
    (message) => message.role === "toolResult",
  );
  return { handle, root, results, background };
}

it.each([
  fauxToolCall("bash", { command: "printf changed > after-completion.txt" }),
  fauxToolCall("write", { path: "after-completion.txt", content: "changed" }),
  fauxToolCall("subagent_spawn", {
    task: "Inspect code",
    description: "Check",
  }),
])(
  "guards $name again after Worker completion in the same batch",
  async (mutation) => {
    const { root, results } = await batchSession([
      fauxToolCall("complete_worker", { status: "abandoned", report: "Done" }),
      mutation,
    ]);
    expect(
      results.map((message) => [message.toolName, message.isError]),
    ).toEqual([
      ["complete_worker", false],
      [mutation.name, true],
    ]);
    expect(existsSync(join(root, "after-completion.txt"))).toBe(false);
  },
);

it("does not launch a Worker after a Researcher handoff in the same batch", async () => {
  const requests: string[] = [];
  const { results } = await batchSession(
    [
      fauxToolCall("refresh_researcher", { handoff: "Continue the research." }),
      fauxToolCall("launch_worker", {
        parent_worker_id: null,
        description: "Probe",
        assignment: "Investigate",
      }),
    ],
    {
      role: "researcher",
      rpc: async (method) => {
        requests.push(method);
        return { result: {} };
      },
    },
  );
  expect(requests).toEqual(["refresh"]);
  expect(results.map((message) => [message.toolName, message.isError])).toEqual(
    [
      ["refresh_researcher", false],
      ["launch_worker", true],
    ],
  );
});

it.each([true, false])(
  "allows review after stopping the last subagent (same batch: %s)",
  async (sameBatch) => {
    const requests: string[] = [];
    const { results } = await batchSession(
      [
        fauxToolCall("subagent_spawn", {
          description: "Inspect",
          task: "Check changes",
        }),
      ],
      {
        async followUp({ messages }, options) {
          const last = messages.at(-1);
          // If the child reaches the model, keep it busy until the Worker stops it.
          if (
            last?.role === "user" &&
            JSON.stringify(last.content).includes("<subagent_context>")
          ) {
            const signal = options?.signal;
            if (signal && !signal.aborted)
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                }),
              );
          }
          if (last?.role === "toolResult") {
            if (last.toolName === "subagent_spawn") {
              const { id } = last.details as { id: string };
              const stop = fauxToolCall("subagent_stop", { id });
              return fauxAssistantMessage(
                sameBatch ? [stop, fauxToolCall("request_review", {})] : stop,
                {
                  stopReason: "toolUse",
                },
              );
            }
            if (last.toolName === "subagent_stop")
              return fauxAssistantMessage(fauxToolCall("request_review", {}), {
                stopReason: "toolUse",
              });
          }
          return fauxAssistantMessage("Done");
        },
        rpc: async (method) => {
          requests.push(method);
          return {
            result: {
              reviewer_id: "reviewer",
              reviewed_commit: "a".repeat(40),
              decision: "approved",
              feedback: "Approved",
            },
          };
        },
      },
    );
    expect(results.map((m) => [m.toolName, m.isError])).toEqual([
      ["subagent_spawn", false],
      ["subagent_stop", false],
      ["request_review", false],
    ]);
    expect(requests).toEqual(["request_review"]);
  },
);

function heldEvaluation(onStart: () => void): EvaluationExecutor {
  return async (_input, execution) => {
    onStart();
    await execution.phase("running");
    await new Promise<void>((resolve) => {
      if (execution.signal.aborted) resolve();
      else
        execution.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
    });
    return { exitCode: null };
  };
}

it("waits for review before starting a formal experiment in the same batch", async () => {
  const events: string[] = [];
  const { results, background } = await batchSession(
    [
      fauxToolCall("request_review", {}),
      fauxToolCall("background_bash", {
        command: "formal",
        evaluation: true,
        wait: 0,
      }),
    ],
    {
      rpc: async () => {
        events.push("review started");
        await new Promise<void>((resolve) => setImmediate(resolve));
        events.push("review finished");
        return {
          result: {
            reviewer_id: "reviewer",
            reviewed_commit: "a".repeat(40),
            decision: "approved",
            feedback: "Approved",
          },
        };
      },
      evaluation: heldEvaluation(() => events.push("experiment started")),
    },
  );
  expect(results.every((message) => !message.isError)).toBe(true);
  expect(background.activeCount()).toBe(1);
  expect(events).toEqual([
    "review started",
    "review finished",
    "experiment started",
  ]);
});

it("admits only one formal background experiment from the same batch", async () => {
  let starts = 0;
  const { results, background } = await batchSession(
    [
      fauxToolCall("background_bash", {
        command: "first",
        evaluation: true,
        wait: 0,
      }),
      fauxToolCall("background_bash", {
        command: "second",
        evaluation: true,
        wait: 0,
      }),
    ],
    {
      evaluation: heldEvaluation(() => {
        starts++;
      }),
    },
  );
  expect(starts).toBe(1);
  expect(background.activeCount()).toBe(1);
  expect(results.map((message) => message.isError)).toEqual([false, true]);
});

it("keeps independent read tools parallel when the batch has no state transition", async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const probe = (
    name: string,
    execute: ToolDefinition["execute"],
  ): ToolDefinition => ({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute,
  });
  const { handle } = await batchSession(
    [fauxToolCall("probe_read_one", {}), fauxToolCall("probe_read_two", {})],
    {
      extraTools: [
        probe("probe_read_one", async () => {
          events.push("first started");
          await Promise.race([
            gate,
            new Promise((resolve) => setTimeout(resolve, 100)),
          ]);
          events.push("first finished");
          return { content: [], details: {} };
        }),
        probe("probe_read_two", async () => {
          events.push("second started");
          release();
          return { content: [], details: {} };
        }),
      ],
    },
  );
  expect(handle.session.agent.toolExecution).toBe("parallel");
  expect(events).toEqual(["first started", "second started", "first finished"]);
});

it.each(["researcher", "worker", "reviewer"] as const)(
  "makes %s lifecycle decisions sequential",
  (role) => {
    const tools = roleTools({ role } as Parameters<typeof roleTools>[0]);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((tool) => tool.executionMode === "sequential")).toBe(
      true,
    );
  },
);

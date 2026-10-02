import { expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  type Usage,
} from "@earendil-works/pi-ai";
import type { Role, SessionRef } from "../../src/protocol/index.js";
import { reference } from "../../src/pi/context.js";
import { durableSessionReference } from "../../src/runner/lifecycle.js";
import { sessionUsage } from "../../src/pi/usage.js";
import * as bridges from "../../src/delegation/child-bridge.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  createContextSource,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();
const initialPrompt = "Current assignment accepted before initialization";

async function attempt(role: Role, summaryFails = true) {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([
    {
      ...fauxAssistantMessage(summaryFails ? "" : "Inherited summary"),
      ...(summaryFails
        ? {
            stopReason: "error" as const,
            errorMessage: "Billed summary failed",
          }
        : {}),
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  ]);
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const summaryCall = vi.spyOn(runtime, "completeSimple");
  const config = structuredClone(contextConfig);
  config.roles.reviewer.compaction = {
    reserveTokens: 640,
    keepRecentTokens: 64,
  };
  const source = reference(createContextSource(root));
  return {
    options: {
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      modelRuntime: runtime,
      initialPrompt,
      ...(role === "worker"
        ? { parentRef: source }
        : role === "reviewer"
          ? { researcherSessionSnapshot: source }
          : { refreshSource: source }),
    },
    summaryCall,
  };
}

function expectPersistedUsage(
  ref: SessionRef,
  role: Role,
  message: string,
  usage: Usage,
) {
  const restored = SessionManager.open(ref.file_path);
  const records = restored.getEntries();
  const recordedUsage = records.filter((entry) => entry.type === "usage");
  expect(recordedUsage).toHaveLength(1);
  expect(recordedUsage[0]).toMatchObject({ usage });
  expect(usage.input).toBeGreaterThan(0);
  expect(sessionUsage(restored.getSessionId(), records).usage).toMatchObject({
    input: usage.input,
    output: usage.output,
    total_tokens:
      usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    incomplete: false,
  });
  expect(
    records.find(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "evoresearch.initialization_error",
    ),
  ).toMatchObject({
    data: { message },
  });
  // Only fresh attempts need the accepted task to create Pi's native file.
  expect(
    records.filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "user" &&
        entry.message.content === initialPrompt,
    ),
  ).toHaveLength(role === "worker" ? 0 : 1);
  expect(
    records.filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "assistant" &&
        entry.message.content.some(
          (part) => part.type === "text" && part.text === "Inherited summary",
        ),
    ),
  ).toEqual([]);
}

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s preserves a billed failed initialization summary in its native session",
  async (role) => {
    const { options, summaryCall } = await attempt(role);
    const recorded: SessionRef[] = [];
    const onInitializationFailure = vi.fn(
      async (manager: SessionManager, error: unknown) => {
        expect(error).toBeInstanceOf(Error);
        recorded.push((await durableSessionReference(manager))!);
      },
    );
    await expect(
      createResearchSession({ ...options, onInitializationFailure }),
    ).rejects.toThrow("Billed summary failed");
    expect(onInitializationFailure).toHaveBeenCalledOnce();
    expectPersistedUsage(
      recorded[0]!,
      role,
      "Billed summary failed",
      (await summaryCall.mock.results[0]!.value).usage,
    );
  },
);

it("preserves successful Reviewer summary usage when later initialization fails", async () => {
  const { options, summaryCall } = await attempt("reviewer", false);
  let recorded: SessionRef | undefined;
  await expect(
    createResearchSession({
      ...options,
      onReviewerContext: () => {
        throw new Error("Reviewer context publication failed");
      },
      onInitializationFailure: async (manager) => {
        recorded = (await durableSessionReference(manager))!;
      },
    }),
  ).rejects.toThrow("Reviewer context publication failed");
  expectPersistedUsage(
    recorded!,
    "reviewer",
    "Reviewer context publication failed",
    (await summaryCall.mock.results[0]!.value).usage,
  );
});

it("still preserves the attempt after cleanup fails and retains both errors if publication also fails", async () => {
  const { options, summaryCall } = await attempt("researcher");
  const createBridge = bridges.createChildBridge;
  const cleanup = vi
    .spyOn(bridges, "createChildBridge")
    .mockImplementation(async (options) => {
      const bridge = await createBridge(options);
      return {
        ...bridge,
        dispose: async () => {
          await bridge.dispose();
          throw new Error("Bridge cleanup failed");
        },
      };
    });
  const release = bindRuntime("failed-initialization", {
    providers: [],
    queryTools: [],
  });
  let recorded: SessionRef | undefined;
  try {
    const error = await withRuntimeScope("failed-initialization", () =>
      createResearchSession({
        ...options,
        onInitializationFailure: async (manager) => {
          recorded = (await durableSessionReference(manager))!;
          throw new Error("Diagnostic publication failed");
        },
      }).catch((error: unknown) => error),
    );
    expect(error).toMatchObject({
      cause: { message: "Billed summary failed" },
    });
    expect(String(error)).toContain("Billed summary failed");
    expect(String(error)).toContain("Bridge cleanup failed");
    expect(String(error)).toContain("Diagnostic publication failed");
    expectPersistedUsage(
      recorded!,
      "researcher",
      "Billed summary failed",
      (await summaryCall.mock.results[0]!.value).usage,
    );
  } finally {
    release();
    cleanup.mockRestore();
  }
});

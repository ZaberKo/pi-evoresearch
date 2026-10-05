import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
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
    fake,
    source,
  };
}

function retrySettings(
  options: Awaited<ReturnType<typeof attempt>>["options"],
  retry: { enabled: boolean; maxRetries: number; baseDelayMs: number },
) {
  mkdirSync(join(options.configRoot, ".pi"), { recursive: true });
  writeFileSync(
    join(options.configRoot, ".pi", "settings.json"),
    JSON.stringify({ retry }),
  );
}

function summaryResponse(errorMessage?: string) {
  return {
    ...fauxAssistantMessage(errorMessage ? "" : "Inherited summary"),
    ...(errorMessage ? { stopReason: "error" as const, errorMessage } : {}),
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

async function summedSummaryUsage(
  call: Awaited<ReturnType<typeof attempt>>["summaryCall"],
) {
  const attempts = await Promise.all(
    call.mock.results.map((result) => result.value),
  );
  return attempts.reduce(
    (sum, response) => ({
      input: sum.input + response.usage.input,
      output: sum.output + response.usage.output,
      total_tokens:
        sum.total_tokens +
        response.usage.input +
        response.usage.output +
        response.usage.cacheRead +
        response.usage.cacheWrite,
    }),
    { input: 0, output: 0, total_tokens: 0 },
  );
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

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s retries a transient initialization summary and records all attempt usage",
  async (role) => {
    const { options, fake, summaryCall, source } = await attempt(role);
    retrySettings(options, { enabled: true, maxRetries: 1, baseDelayMs: 1 });
    fake.setResponses([
      summaryResponse("503 service unavailable"),
      summaryResponse(),
    ]);
    const handle = await createResearchSession(options);
    try {
      expect(summaryCall).toHaveBeenCalledTimes(2);
      expect(
        handle.manager.getEntries().filter((entry) => entry.type === "usage"),
      ).toHaveLength(2);
      expect(
        sessionUsage(handle.manager.getSessionId(), handle.manager.getEntries())
          .usage,
      ).toMatchObject(await summedSummaryUsage(summaryCall));
      expect(reference(SessionManager.open(source.file_path))).toEqual(source);
    } finally {
      await handle.dispose();
    }
  },
);

it.each([
  {
    name: "quota exhaustion",
    message: "429 insufficient_quota",
    enabled: true,
    attempts: 1,
  },
  {
    name: "disabled retries",
    message: "503 service unavailable",
    enabled: false,
    attempts: 1,
  },
  {
    name: "exhausted retries",
    message: "503 service unavailable",
    enabled: true,
    attempts: 2,
  },
])("preserves summary usage and source after $name", async (test) => {
  const { options, fake, summaryCall, source } = await attempt("researcher");
  retrySettings(options, {
    enabled: test.enabled,
    maxRetries: 1,
    baseDelayMs: 1,
  });
  fake.setResponses([
    summaryResponse(test.message),
    summaryResponse(test.message),
    summaryResponse(),
  ]);
  let failedSession: SessionRef | undefined;
  await expect(
    createResearchSession({
      ...options,
      onInitializationFailure: async (manager) => {
        failedSession = (await durableSessionReference(manager))!;
      },
    }),
  ).rejects.toThrow(test.message);
  expect(summaryCall).toHaveBeenCalledTimes(test.attempts);
  const restored = SessionManager.open(failedSession!.file_path);
  expect(
    restored.getEntries().filter((entry) => entry.type === "usage"),
  ).toHaveLength(test.attempts);
  expect(
    sessionUsage(restored.getSessionId(), restored.getEntries()).usage,
  ).toMatchObject(await summedSummaryUsage(summaryCall));
  expect(reference(SessionManager.open(source.file_path))).toEqual(source);
});

it("preserves a returned API failure and usage when summary cancellation also occurs", async () => {
  const { options, summaryCall, source } = await attempt("researcher");
  retrySettings(options, { enabled: true, maxRetries: 3, baseDelayMs: 1 });
  const controller = new AbortController();
  const message = "429 insufficient_quota\nResearch stopped";
  const response = {
    ...summaryResponse(message),
    stopReason: "aborted" as const,
  };
  summaryCall.mockImplementationOnce(async () => {
    controller.abort(new Error("Research stopped"));
    return response;
  });
  let failedSession: SessionRef | undefined;
  await expect(
    createResearchSession({
      ...options,
      signal: controller.signal,
      onInitializationFailure: async (manager) => {
        failedSession = (await durableSessionReference(manager))!;
      },
    }),
  ).rejects.toThrow(message);
  expect(summaryCall).toHaveBeenCalledOnce();
  expectPersistedUsage(failedSession!, "researcher", message, response.usage);
  expect(reference(SessionManager.open(source.file_path))).toEqual(source);
});

it("cancels initialization retry backoff without another request or duplicate usage", async () => {
  const { options, fake, summaryCall, source } = await attempt("researcher");
  retrySettings(options, { enabled: true, maxRetries: 3, baseDelayMs: 60_000 });
  fake.setResponses([
    summaryResponse("503 service unavailable"),
    summaryResponse(),
  ]);
  const controller = new AbortController();
  summaryCall.mockImplementationOnce(async () => {
    // Complete and bill the first request before aborting its retry delay.
    setTimeout(() => controller.abort(new Error("Research stopped")), 0);
    return summaryResponse("503 service unavailable");
  });
  let failedSession: SessionRef | undefined;
  await expect(
    createResearchSession({
      ...options,
      signal: controller.signal,
      onInitializationFailure: async (manager) => {
        failedSession = (await durableSessionReference(manager))!;
      },
    }),
  ).rejects.toThrow("Research stopped");
  expect(summaryCall).toHaveBeenCalledOnce();
  const restored = SessionManager.open(failedSession!.file_path);
  expect(
    restored.getEntries().filter((entry) => entry.type === "usage"),
  ).toHaveLength(1);
  expect(reference(SessionManager.open(source.file_path))).toEqual(source);
});

it.each([
  { message: "503 service unavailable", succeeds: true, attempts: 2 },
  { message: "429 insufficient_quota", succeeds: false, attempts: 1 },
])(
  "Researcher compact applies the same summary retry policy for $message",
  async (test) => {
    const { options, fake, summaryCall, source } = await attempt("researcher");
    retrySettings(options, { enabled: true, maxRetries: 1, baseDelayMs: 1 });
    fake.setResponses([summaryResponse(test.message), summaryResponse()]);
    const handle = await createResearchSession({
      ...options,
      sessionRef: source,
      refreshSource: undefined,
      factsPrompt: "Current evidence remains exact: loss=0.123456789",
    });
    try {
      const compact = handle.compactWhenIdle();
      if (test.succeeds) await compact;
      else await expect(compact).rejects.toThrow();
      expect(summaryCall).toHaveBeenCalledTimes(test.attempts);
      const compactions = handle.manager
        .getEntries()
        .filter((entry) => entry.type === "compaction");
      expect(compactions).toHaveLength(test.succeeds ? 1 : 0);
      if (test.succeeds)
        expect(compactions[0]!.summary).toContain("loss=0.123456789");
      expect(
        sessionUsage(handle.manager.getSessionId(), handle.manager.getEntries())
          .usage,
      ).toMatchObject(await summedSummaryUsage(summaryCall));
    } finally {
      await handle.dispose();
    }
  },
);

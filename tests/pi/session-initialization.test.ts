import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Usage,
} from "@earendil-works/pi-ai";
import type { Role, SessionRef } from "../../src/protocol/index.js";
import { reviewerHistory } from "../../src/domain/review.js";
import type { Review } from "../../src/protocol/index.js";
import { reference } from "../../src/pi/context.js";
import { readRecordedSession } from "../../src/pi/session-records.js";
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

it.each([
  {
    stopReason: "length" as const,
    message: "generation hit the token cap and the summary is incomplete",
  },
  { stopReason: "toolUse" as const, message: "attempted to call a tool" },
])(
  "does not replace refresh context with a $stopReason summary",
  async ({ stopReason, message }) => {
    const { options, source, summaryCall, fake } = await attempt(
      "researcher",
      false,
    );
    const original = readRecordedSession(source, options.cwd).manager;
    fake.setResponses(
      Array.from({ length: 4 }, () =>
        fauxAssistantMessage(
          stopReason === "length"
            ? "Partial summary"
            : fauxToolCall("read", { path: "research.md" }),
          { stopReason },
        ),
      ),
    );
    let diagnostic: SessionRef | undefined;
    await expect(
      createResearchSession({
        ...options,
        sessionRef: source,
        onInitializationFailure: async (manager) => {
          diagnostic = (await durableSessionReference(manager))!;
        },
      }),
    ).rejects.toThrow(message);
    expect(summaryCall).toHaveBeenCalledTimes(4);
    const saved = readRecordedSession(diagnostic!, options.cwd).manager;
    expect(saved.buildSessionContext().messages).toEqual(
      original.buildSessionContext().messages,
    );
    expect(
      saved.getEntries().filter((entry) => entry.type === "compaction"),
    ).toEqual(
      original.getEntries().filter((entry) => entry.type === "compaction"),
    );
    expect(
      sessionUsage(saved.getSessionId(), saved.getEntries()).usage.total_tokens,
    ).toBe((await summedSummaryUsage(summaryCall)).total_tokens);
  },
);

it("resumes the last completed Reviewer decision without inheriting a failed attempt in the same JSONL", async () => {
  const { options, summaryCall } = await attempt("reviewer", false);
  const manager = SessionManager.create(
    options.cwd,
    join(options.agentDir, "prior"),
  );
  manager.appendMessage({
    role: "user",
    content: "Original assignment",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Completed decision"));
  const original = reference(manager);
  manager.appendMessage({
    role: "user",
    content: "Retry",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Partial failed attempt"));
  const failed = reference(manager);
  const reviews = [
    { reviewer_id: "same", status: "completed", session: original },
    { reviewer_id: "same", status: "failed", session: failed },
  ] as Review[];
  expect(reviewerHistory(reviews.slice(0, 1), "same")).toMatchObject({
    session: original,
    fork: false,
  });
  const history = reviewerHistory(reviews, "same");
  expect(history).toMatchObject({ session: original, fork: true });
  const handle = await createResearchSession({
    ...options,
    forkSource: history.session,
  });
  try {
    expect(handle.manager.getSessionId()).not.toBe(original.session_id);
    const text = JSON.stringify(handle.session.messages);
    expect(text).toContain("Completed decision");
    expect(text).not.toContain("Partial failed attempt");
    expect(
      JSON.stringify(
        readRecordedSession(failed, options.cwd).manager.getBranch(),
      ),
    ).toContain("Partial failed attempt");
    expect(summaryCall).not.toHaveBeenCalled();
  } finally {
    await handle.dispose();
  }
});

it("refreshes the same Agent repeatedly without retaining a dialogue tail or duplicating usage", async () => {
  const { options, source, summaryCall, fake } = await attempt(
    "researcher",
    false,
  );
  fake.setResponses([summaryResponse(), summaryResponse()]);
  const original = readRecordedSession(
    source,
    options.cwd,
  ).manager.getEntries();
  let ref = source;
  const handle = await createResearchSession({
    ...options,
    sessionRef: ref,
    refreshSource: undefined,
  });
  const agent = handle.session.agent;
  try {
    for (let round = 1; round <= 2; round++) {
      await handle.refreshWhenIdle();
      expect(handle.session.agent).toBe(agent);
      expect(handle.manager.getSessionFile()).toBe(source.file_path);
      expect(handle.manager.getSessionId()).toBe(source.session_id);
      expect(handle.manager.getEntries().slice(0, original.length)).toEqual(
        original,
      );
      const context = handle.session.messages;
      expect(context).toHaveLength(1);
      expect(JSON.stringify(context)).toContain("Inherited summary");
      expect(JSON.stringify(context)).not.toContain(
        "Recent decision retained verbatim",
      );
      expect(
        sessionUsage(handle.manager.getSessionId(), handle.manager.getEntries())
          .usage.total_tokens,
      ).toBe((await summedSummaryUsage(summaryCall)).total_tokens);
      handle.manager.appendMessage({
        role: "user",
        content: `After refresh ${round}`,
        timestamp: Date.now(),
      });
      handle.manager.appendMessage(fauxAssistantMessage(`Decision ${round}`));
      ref = (await durableSessionReference(handle.manager))!;
    }
  } finally {
    await handle.dispose();
  }
  expect(summaryCall).toHaveBeenCalledTimes(2);
  const saved = readRecordedSession(ref, options.cwd).manager;
  expect(
    saved
      .getEntries()
      .filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "evoresearch.usage_scope",
      ),
  ).toHaveLength(1);
  expect(JSON.stringify(saved.getEntries())).toContain("After refresh 1");
  expect(JSON.stringify(saved.buildSessionContext().messages)).not.toContain(
    "After refresh 1",
  );
  expect(JSON.stringify(saved.buildSessionContext().messages)).toContain(
    "After refresh 2",
  );
  // Earlier dashboard frames and Reviewer snapshots remain bounded by their references.
  expect(readRecordedSession(source, options.cwd).manager.getEntries()).toEqual(
    original,
  );
  const resumed = await createResearchSession({
    ...options,
    sessionRef: ref,
    refreshSource: undefined,
  });
  try {
    expect(summaryCall).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(resumed.session.messages)).toContain(
      "After refresh 2",
    );
  } finally {
    await resumed.dispose();
  }
});

it("keeps input submitted during an in-place refresh out of the summary and delivers it afterwards", async () => {
  const { options, source, fake } = await attempt("researcher", false);
  let markStarted!: () => void;
  let releaseSummary!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseSummary = resolve;
  });
  const handle = await createResearchSession({
    ...options,
    sessionRef: source,
    refreshSource: undefined,
    summarize: async (request) => {
      expect(JSON.stringify(request.messages)).not.toContain(
        "Input submitted during refresh",
      );
      markStarted();
      await release;
      return "New summary without dialogue tail";
    },
  });
  fake.setResponses([
    (context) => {
      const text = JSON.stringify(context.messages);
      expect(text).toContain("New summary without dialogue tail");
      expect(text).toContain("Input submitted during refresh");
      expect(text).not.toContain("Recent decision retained verbatim");
      return fauxAssistantMessage("Input processed after refresh.");
    },
  ]);
  try {
    const refresh = handle.refreshWhenIdle();
    await started;
    const input = handle.promptWhenReady("Input submitted during refresh");
    expect(fake.state.callCount).toBe(0);
    releaseSummary();
    await Promise.all([refresh, input]);
    expect(fake.state.callCount).toBe(1);
    expect(handle.sessionRef()).toMatchObject({
      file_path: source.file_path,
      session_id: source.session_id,
    });
  } finally {
    releaseSummary();
    await handle.dispose();
  }
});

it("does not replace context when refresh is cancelled while preparing its continuation message", async () => {
  const { options, source } = await attempt("researcher", false);
  let factsStarted!: () => void;
  let releaseFacts!: () => void;
  const started = new Promise<void>((resolve) => {
    factsStarted = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseFacts = resolve;
  });
  const handle = await createResearchSession({
    ...options,
    sessionRef: source,
    refreshSource: undefined,
    summarize: async () => "Summary prepared",
    continuationPrompt: async () => {
      factsStarted();
      await release;
      return "Current facts";
    },
  });
  try {
    const before = structuredClone(handle.session.messages);
    const refresh = handle.refreshWhenIdle();
    const rejected = expect(refresh).rejects.toThrow(
      "Research input was aborted",
    );
    await started;
    await handle.abort();
    releaseFacts();
    await rejected;
    expect(handle.session.messages).toEqual(before);
  } finally {
    releaseFacts();
    await handle.dispose();
  }
});

it("preserves the active Agent context if an in-place refresh summary fails", async () => {
  const { options, source } = await attempt("researcher");
  const handle = await createResearchSession({
    ...options,
    sessionRef: source,
    refreshSource: undefined,
  });
  try {
    const before = structuredClone(handle.session.messages);
    await expect(handle.refreshWhenIdle()).rejects.toThrow(
      "Billed summary failed",
    );
    expect(handle.session.messages).toEqual(before);
    expect(handle.sessionRef()).toMatchObject({
      file_path: source.file_path,
      session_id: source.session_id,
    });
  } finally {
    await handle.dispose();
  }
});

it("preserves the pre-refresh context when summarizing the same session fails", async () => {
  const { options, source, summaryCall } = await attempt("researcher");
  retrySettings(options, { enabled: false, maxRetries: 0, baseDelayMs: 1 });
  const original = readRecordedSession(source, options.cwd).manager;
  let diagnostic: SessionRef | undefined;
  await expect(
    createResearchSession({
      ...options,
      sessionRef: source,
      onInitializationFailure: async (manager) => {
        diagnostic = (await durableSessionReference(manager))!;
      },
    }),
  ).rejects.toThrow("Billed summary failed");
  expect(diagnostic?.file_path).toBe(source.file_path);
  const saved = readRecordedSession(diagnostic!, options.cwd).manager;
  expect(saved.buildSessionContext().messages).toEqual(
    original.buildSessionContext().messages,
  );
  expect(
    sessionUsage(saved.getSessionId(), saved.getEntries()).usage.total_tokens,
  ).toBe((await summedSummaryUsage(summaryCall)).total_tokens);
  expect(readRecordedSession(source, options.cwd).manager.getEntries()).toEqual(
    original.getEntries(),
  );
});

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
  const summaryCall = vi.spyOn(runtime, "streamSimple");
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
    call.mock.results.map((result) => result.value.result()),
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

function expectPersistedUsage(ref: SessionRef, message: string, usage: Usage) {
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
    data: { message: expect.stringContaining(message) },
  });
  // Only fresh attempts need the accepted task to create Pi's native file.
  expect(
    records.filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "user" &&
        entry.message.content === initialPrompt,
    ),
  ).toHaveLength(1);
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
      "Billed summary failed",
      (await summaryCall.mock.results[0]!.value.result()).usage,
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
    "Reviewer context publication failed",
    (await summaryCall.mock.results[0]!.value.result()).usage,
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
      cause: { message: expect.stringContaining("Billed summary failed") },
    });
    expect(String(error)).toContain("Billed summary failed");
    expect(String(error)).toContain("Bridge cleanup failed");
    expect(String(error)).toContain("Diagnostic publication failed");
    expectPersistedUsage(
      recorded!,
      "Billed summary failed",
      (await summaryCall.mock.results[0]!.value.result()).usage,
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
  summaryCall.mockImplementationOnce(() => {
    const stream = createAssistantMessageEventStream();
    stream.end(response);
    controller.abort(new Error("Research stopped"));
    return stream;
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
  expectPersistedUsage(failedSession!, message, response.usage);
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
  summaryCall.mockImplementationOnce(() => {
    const stream = createAssistantMessageEventStream();
    stream.end(summaryResponse("503 service unavailable"));
    // Complete and bill the first request before aborting its retry delay.
    setTimeout(() => controller.abort(new Error("Research stopped")), 0);
    return stream;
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
      continuationPrompt: () =>
        "Current evidence remains exact: loss=0.123456789",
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
      if (test.succeeds) {
        expect(compactions[0]!.summary).not.toContain("loss=0.123456789");
        expect(
          JSON.stringify(handle.manager.buildSessionContext().messages),
        ).toContain("loss=0.123456789");
      }
      expect(
        sessionUsage(handle.manager.getSessionId(), handle.manager.getEntries())
          .usage,
      ).toMatchObject(await summedSummaryUsage(summaryCall));
    } finally {
      await handle.dispose();
    }
  },
);

import { LLMRequestHandler } from "../../src/llm/request.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  contentText,
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { ModelControl } from "../../src/pi/model-control.js";
import { createSummaryStream } from "../../src/pi/summary-request.js";
import {
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

async function fixture() {
  const root = directory();
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  const runtime = await createContextRuntime(root, fake.provider);
  const model = runtime.getModel("faux", "test")!;
  const manager = SessionManager.create(root, join(root, "session"));
  manager.appendMessage({
    role: "user",
    content: "Actual Agent task",
    timestamp: 0,
  });
  const before = structuredClone(manager.buildSessionContext().messages);
  const request = vi.spyOn(runtime, "streamSimple");
  const context = normalizeContext({
    systemPrompt: "Summary-only system",
    messages: [
      { role: "user", content: "Original summary instructions", timestamp: 0 },
    ],
  });
  return { fake, runtime, model, manager, before, request, context };
}

it.each(["truncated", "empty", "thinking"] as const)(
  "corrects a %s summary in a second turn without persisting the temporary conversation",
  async (kind) => {
    const f = await fixture();
    const response =
      kind === "truncated"
        ? fauxAssistantMessage("PARTIAL_SUMMARY", { stopReason: "length" })
        : kind === "thinking"
          ? fauxAssistantMessage([
              { type: "thinking", thinking: "PRIVATE_SUMMARY_REASONING" },
            ])
          : fauxAssistantMessage("  ");
    f.fake.setResponses([response, fauxAssistantMessage("Complete summary")]);
    const stream = createSummaryStream({
      ...f,
      retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
    });
    const result = await (await stream(f.model, f.context)).result();
    expect(contentText(result.content)).toBe("Complete summary");
    expect(f.request).toHaveBeenCalledTimes(2);
    const initial = f.request.mock.calls[0]![1];
    const corrected = f.request.mock.calls[1]![1];
    expect(initial).toEqual(f.context);
    expect(corrected.messages.slice(0, 2)).toEqual(initial.messages);
    expect(corrected.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(corrected.messages[2]).toEqual(
      await f.request.mock.results[0]!.value.result(),
    );
    const feedback = contentText(corrected.messages[3]!.content);
    expect(feedback).toContain("Return only a complete summary");
    if (kind === "truncated") {
      expect(feedback).toContain("token cap");
      expect(feedback).toContain("2048 tokens");
      expect(feedback).toContain("Rewrite the entire summary");
    } else expect(feedback).toContain("empty text");
    expect(f.manager.buildSessionContext().messages).toEqual(f.before);
    expect(
      f.manager.getEntries().filter((entry) => entry.type === "usage"),
    ).toHaveLength(2);
    const saved = readFileSync(f.manager.getSessionFile()!, "utf8");
    expect(saved).not.toContain("PARTIAL_SUMMARY");
    expect(saved).not.toContain("PRIVATE_SUMMARY_REASONING");
    expect(saved).not.toContain("Original summary instructions");
    expect(saved).not.toContain("Return only a complete summary");
  },
);

it("rejects every generated tool call with a matching error result before requesting a complete summary", async () => {
  const f = await fixture();
  const tools = [
    fauxToolCall("bash", { command: "touch MUST_NOT_EXIST" }),
    fauxToolCall("read", { path: "private.txt" }),
  ];
  f.fake.setResponses([
    fauxAssistantMessage(tools, { stopReason: "toolUse" }),
    fauxAssistantMessage("Summary without tools"),
  ]);
  const stream = createSummaryStream({
    ...f,
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
  });
  await (await stream(f.model, f.context)).result();
  const corrected = f.request.mock.calls[1]![1];
  expect(corrected.messages.map((message) => message.role)).toEqual([
    "system",
    "user",
    "assistant",
    "toolResult",
    "toolResult",
    "user",
  ]);
  for (const [index, tool] of tools.entries()) {
    expect(corrected.messages[3 + index]).toMatchObject({
      role: "toolResult",
      toolCallId: tool.id,
      toolName: tool.name,
      isError: true,
      content: [
        { type: "text", text: expect.stringContaining("Tool not executed") },
      ],
    });
  }
  expect(contentText(corrected.messages.at(-1)!.content)).toContain(
    "This is a compaction request",
  );
  // The adapter has only a model runtime, with no tool executor or Agent loop.
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(f.manager.buildSessionContext().messages).toEqual(f.before);
});

it("bounds corrections across different invalid outputs and releases the conversation before the next request", async () => {
  const f = await fixture();
  f.fake.setResponses([
    fauxAssistantMessage("Partial", { stopReason: "length" }),
    fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("  "),
    fauxAssistantMessage(" "),
    fauxAssistantMessage("Fresh summary"),
  ]);
  const stream = createSummaryStream({
    ...f,
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
  });
  await expect(stream(f.model, f.context)).rejects.toThrow(
    "Summary generation failed after 4 responses: Summary generation returned empty text",
  );
  expect(f.request).toHaveBeenCalledTimes(4);
  expect(f.request.mock.calls[3]![1].messages.map((m) => m.role)).toEqual([
    "system",
    "user",
    "assistant",
    "user",
    "assistant",
    "toolResult",
    "user",
    "assistant",
    "user",
  ]);
  await (await stream(f.model, f.context)).result();
  expect(f.request.mock.calls[4]![1]).toEqual(f.context);
  expect(f.manager.buildSessionContext().messages).toEqual(f.before);
});

it.each([false, true])(
  "reports input overflow with model/window/provider details instead of correction or API recovery (silent=%s)",
  async (silent) => {
    const f = await fixture();
    const recover = vi.fn(async () => {
      throw new Error("Unexpected API recovery for context overflow");
    });
    const control = new ModelControl({
      signal: new AbortController().signal,
      waitBeforeRequest: async () => {},
      isRequestFailure: () => true,
      recover,
      onError: () => {},
    });
    const overflow = silent
      ? fauxAssistantMessage("", { stopReason: "length" })
      : fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "prompt is too long: 40000 tokens > 32768 maximum",
        });
    if (silent) {
      overflow.usage = { ...overflow.usage, input: 32768, output: 0 };
      // Faux computes its own usage; supply this provider-specific response
      // at the runtime boundary to preserve its reported token counts.
      const output = createAssistantMessageEventStream();
      output.end(overflow);
      f.request.mockReturnValueOnce(output);
    } else f.fake.setResponses([overflow]);
    const stream = createSummaryStream({
      ...f,
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
      modelControl: control,
    });
    const failure = stream(f.model, f.context);
    await expect(failure).rejects.toThrow("faux/test");
    await expect(failure).rejects.toThrow("32768 tokens");
    await expect(failure).rejects.toThrow("Use a model with a larger context");
    await expect(failure).rejects.toThrow(
      silent ? "input=32768" : "40000 tokens > 32768 maximum",
    );
    expect(f.request).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled();
  },
);

it("preserves the corrective turn across API retries and pause/resume without consuming another correction", async () => {
  const f = await fixture();
  let resumed!: () => void;
  const wait = new Promise<void>((resolve) => {
    resumed = resolve;
  });
  const recover = vi.fn(async () => wait);
  const control = new ModelControl({
    signal: new AbortController().signal,
    waitBeforeRequest: async () => {},
    isRequestFailure: () => true,
    recover,
    onError: () => {},
  });
  f.fake.setResponses([
    fauxAssistantMessage("TRUNCATED", { stopReason: "length" }),
    ...Array.from({ length: 4 }, () =>
      fauxAssistantMessage("FAILED_API_TEXT", {
        stopReason: "error",
        errorMessage: "503 service unavailable",
      }),
    ),
    fauxAssistantMessage("Complete summary after restoration"),
  ]);
  const stream = createSummaryStream({
    ...f,
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    modelControl: control,
  });
  const completion = stream(f.model, f.context);
  try {
    await expect.poll(() => recover.mock.calls.length).toBe(1);
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.manager.buildSessionContext().messages).toEqual(f.before);
  } finally {
    resumed();
  }
  const result = await (await completion).result();
  expect(contentText(result.content)).toBe(
    "Complete summary after restoration",
  );
  expect(recover).toHaveBeenCalledTimes(2);
  expect(f.request).toHaveBeenCalledTimes(6);
  const payloads = f.request.mock.calls.map(([, context]) => context);
  expect(payloads.slice(2)).toEqual(
    Array.from({ length: 4 }, () => payloads[1]),
  );
  expect(JSON.stringify(payloads)).not.toContain("FAILED_API_TEXT");
  expect(
    f.manager.getEntries().filter((entry) => entry.type === "usage"),
  ).toHaveLength(6);
});

it("does not retry or persist a correction after stop aborts its request", async () => {
  const f = await fixture();
  const controller = new AbortController();
  f.fake.setResponses([
    fauxAssistantMessage("Partial", { stopReason: "length" }),
    () => {
      controller.abort(new Error("Research stopped during correction"));
      return fauxAssistantMessage("", { stopReason: "aborted" });
    },
    fauxAssistantMessage("MUST_NOT_RUN"),
  ]);
  const stream = createSummaryStream({
    ...f,
    signal: controller.signal,
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
  });
  await expect(stream(f.model, f.context)).rejects.toMatchObject({
    message: "Request was aborted",
    cause: expect.objectContaining({
      message: "Research stopped during correction",
    }),
  });
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(f.manager.buildSessionContext().messages).toEqual(f.before);
});

it("leaves ordinary text containing DSML alone", async () => {
  const f = await fixture();
  const text = "<｜DSML｜calls> model text </｜DSML｜calls>";
  f.fake.setResponses([fauxAssistantMessage(text)]);
  const stream = createSummaryStream({
    ...f,
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
  });
  expect(
    contentText((await (await stream(f.model, f.context)).result()).content),
  ).toBe(text);
  expect(f.request).toHaveBeenCalledOnce();
});

it("accepts a complete summary even when reported input exceeds the configured model window", async () => {
  const f = await fixture();
  const response = fauxAssistantMessage("Complete summary from the provider");
  response.usage = { ...response.usage, input: 64000 };
  const output = createAssistantMessageEventStream();
  output.end(response);
  f.request.mockReturnValueOnce(output);
  const stream = createSummaryStream({
    ...f,
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 1 },
  });
  const result = await (await stream(f.model, f.context)).result();
  expect(contentText(result.content)).toBe(
    "Complete summary from the provider",
  );
  expect(f.request).toHaveBeenCalledOnce();
  expect(f.manager.buildSessionContext().messages).toEqual(f.before);
});

it.each([false, true])(
  "keeps the billed provider failure if cancellation arrives during slot release (retry=%s)",
  async (enabled) => {
    const f = await fixture();
    const controller = new AbortController();
    const reason = new Error("Research stopped");
    const handler = new LLMRequestHandler(
      {
        acquire: async () => true,
        release: async () => {
          controller.abort(reason);
        },
      },
      30000,
    );
    f.fake.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "503 service unavailable",
      }),
    ]);
    const stream = createSummaryStream({
      ...f,
      signal: controller.signal,
      wrapModelStream: handler.wrapStream,
      retry: { enabled, maxRetries: 2, baseDelayMs: 1 },
    });
    await expect(stream(f.model, f.context)).rejects.toMatchObject({
      message: "503 service unavailable",
      cause: reason,
    });
    expect(f.request).toHaveBeenCalledOnce();
    expect(
      f.manager.getEntries().filter((entry) => entry.type === "usage"),
    ).toHaveLength(1);
  },
);

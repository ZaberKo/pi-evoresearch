import { expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { prepareSessionSummary } from "../../src/pi/summary.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

async function fixture(maxTokens: number) {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const config = structuredClone(contextConfig);
  // This setting controls compaction, not the capacity of a summary request.
  config.roles.researcher.compaction = {
    reserveTokens: 16384,
    keepRecentTokens: 64,
  };
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 8192, maxTokens }],
    tokensPerSecond: Infinity,
  });
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const call = vi.spyOn(runtime, "streamSimple");
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    modelRuntime: runtime,
    initialPrompt: "Current assignment",
  });
  const prepared = await prepareSessionSummary({
    session: handle.session,
    runtime,
    manager: handle.manager,
  });
  return { handle, fake, call, prepared };
}

it.each([8192, 16384])(
  "lets Pi fit the output limit to the request when the model limit is %s",
  async (maxTokens) => {
    const { handle, fake, call, prepared } = await fixture(maxTokens);
    fake.setResponses([fauxAssistantMessage("Complete summary")]);
    try {
      await expect(
        prepared.summarize({
          role: "researcher",
          instructions: "Summarize the research",
          messages: [
            { role: "user", content: "A short discussion", timestamp: 0 },
          ],
        }),
      ).resolves.toBe("Complete summary");
      expect(call).toHaveBeenCalledOnce();
      const options = call.mock.calls[0]![2];
      expect(options?.maxTokens).toBeUndefined();
      expect(options?.cacheRetention).toBe("none");
      expect(options?.sessionId).toBe(handle.manager.getSessionId());
    } finally {
      await handle.dispose();
    }
  },
);

it("passes intact history to Pi and preserves context and usage when the provider rejects it", async () => {
  const { handle, fake, call, prepared } = await fixture(8192);
  const response = fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage: "maximum context length exceeded",
  });
  fake.setResponses([response]);
  const context = handle.manager.buildSessionContext().messages;
  const conversation = "Original research details ".repeat(10000);
  try {
    await expect(
      prepared.summarize({
        role: "researcher",
        instructions: "Summarize the research",
        previousSummary: "Previous findings",
        messages: [{ role: "user", content: conversation, timestamp: 0 }],
      }),
    ).rejects.toThrow("maximum context length exceeded");
    expect(call).toHaveBeenCalledOnce();
    const request = call.mock.calls[0]![1];
    expect(
      request.messages.filter((message) => message.role === "user"),
    ).toHaveLength(1);
    expect(JSON.stringify(request.messages)).toContain(conversation);
    expect(JSON.stringify(request.messages)).toContain(
      "<previous-summary>\\nPrevious findings\\n</previous-summary>",
    );
    expect(handle.manager.buildSessionContext().messages).toEqual(context);
    expect(
      handle.manager.getEntries().filter((entry) => entry.type === "usage"),
    ).toEqual([expect.objectContaining({ kind: "research_summary" })]);
  } finally {
    await handle.dispose();
  }
});

it("uses Pi's summary prompt and serializer, placing role instructions after the quoted conversation", async () => {
  const { handle, fake, call, prepared } = await fixture(8192);
  const tool = fauxToolCall("read", { path: "implementation.py" });
  const longResult = "TOOL_OUTPUT ".repeat(400) + "TRUNCATED_TAIL";
  const instructions =
    "Preserve experiment commits for the child Worker's separate assignment.";
  fake.setResponses([
    fauxAssistantMessage("Implementation and experiment background"),
  ]);
  try {
    await prepared.summarize({
      role: "worker",
      instructions,
      previousSummary: "Previous implementation findings",
      messages: [
        { role: "system", content: "PARENT_WORKER_SYSTEM", timestamp: 0 },
        { role: "user", content: "PARENT_TASK", timestamp: 0 },
        fauxAssistantMessage(
          [{ type: "thinking", thinking: "PRIVATE_REASONING" }, tool],
          { stopReason: "toolUse" },
        ),
        {
          role: "toolResult",
          toolCallId: tool.id,
          toolName: "read",
          content: [{ type: "text", text: longResult }],
          isError: false,
          timestamp: 0,
        },
      ],
    });
    const request = call.mock.calls[0]![1];
    expect(request.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
    ]);
    const system = contentText(request.messages[0]!.content);
    const user = contentText(request.messages[1]!.content);
    expect(system).toContain("You are a context summarization assistant.");
    expect(system).not.toContain(instructions);
    expect(user).toContain("<conversation>\n[User]: PARENT_TASK");
    expect(user).toContain(
      '[Assistant tool calls]: read(path="implementation.py")',
    );
    expect(user).toContain("[Tool result]: TOOL_OUTPUT");
    expect(user).toContain("characters truncated]");
    expect(user).not.toContain("TRUNCATED_TAIL");
    expect(user).not.toContain("PRIVATE_REASONING");
    expect(JSON.stringify(request)).not.toContain("PARENT_WORKER_SYSTEM");
    expect(user).toContain(
      "<previous-summary>\nPrevious implementation findings\n</previous-summary>",
    );
    expect(user).toContain("Update the existing structured summary");
    expect(user).toContain("## Next Steps");
    expect(user.endsWith(`Additional focus: ${instructions}`)).toBe(true);
    expect(request.tools).toBeUndefined();
    expect(
      handle.manager.getEntries().filter((entry) => entry.type === "usage"),
    ).toHaveLength(1);
  } finally {
    await handle.dispose();
  }
});

it.each([
  {
    response: fauxAssistantMessage("Partial summary", { stopReason: "length" }),
    error: "summary is incomplete",
  },
  {
    response: fauxAssistantMessage(
      fauxToolCall("bash", { command: "echo unexpected" }),
      { stopReason: "toolUse" },
    ),
    error: "attempted to call a tool",
  },
  {
    response: fauxAssistantMessage("Partial summary", {
      stopReason: "aborted",
    }),
    error: "Summary request cancelled",
  },
  { response: fauxAssistantMessage("  "), error: "returned empty text" },
])(
  "rejects invalid summary output: $error, preserving context and billed usage",
  async ({ response, error }) => {
    const { handle, fake, call, prepared } = await fixture(8192);
    const before = structuredClone(handle.session.messages);
    const attempts = response.stopReason === "aborted" ? 1 : 4;
    fake.setResponses(
      Array.from({ length: attempts }, () => structuredClone(response)),
    );
    try {
      await expect(
        prepared.summarize({
          role: "researcher",
          instructions: "Preserve research decisions",
          messages: [
            { role: "user", content: "Earlier discussion", timestamp: 0 },
          ],
        }),
      ).rejects.toThrow(error);
      expect(handle.session.messages).toEqual(before);
      expect(
        handle.manager.getEntries().filter((entry) => entry.type === "usage"),
      ).toEqual(
        await Promise.all(
          call.mock.results.map(async (attempt) =>
            expect.objectContaining({
              kind: "research_summary",
              usage: (await attempt.value.result()).usage,
            }),
          ),
        ),
      );
      expect(call).toHaveBeenCalledTimes(attempts);
      expect(
        handle.manager
          .getEntries()
          .some((entry) => entry.type === "compaction"),
      ).toBe(false);
    } finally {
      await handle.dispose();
    }
  },
);

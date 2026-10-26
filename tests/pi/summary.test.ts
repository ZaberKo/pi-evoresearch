import { expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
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
  const call = vi.spyOn(runtime, "completeSimple");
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
          conversation: "A short discussion",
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
        conversation,
      }),
    ).rejects.toThrow("maximum context length exceeded");
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0]![1].messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: `Previous summary:\nPrevious findings\n\n${conversation}`,
      }),
    ]);
    expect(handle.manager.buildSessionContext().messages).toEqual(context);
    expect(
      handle.manager.getEntries().filter((entry) => entry.type === "usage"),
    ).toEqual([expect.objectContaining({ kind: "research_summary" })]);
  } finally {
    await handle.dispose();
  }
});

import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createResearchSession } from "../support/research-session.js";
import { settledRoleError } from "../../src/runner/main.js";
import { mergeConfig } from "../../src/config/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it("does not fail a role at intermediate agent_end when native overflow compaction recovers", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-overflow-recovery-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 64 },
      retry: { enabled: false },
    }),
  );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  let ordinaryRequests = 0,
    summaryRequests = 0;
  fake.setResponses(
    Array.from({ length: 10 }, () => (context) => {
      if (
        getCurrentSystemPrompt(context.messages)?.startsWith(
          "You are a context summarization assistant.",
        )
      ) {
        summaryRequests++;
        return fauxAssistantMessage(
          "A compact summary of the earlier research evidence.",
        );
      }
      ordinaryRequests++;
      if (ordinaryRequests === 1)
        return fauxAssistantMessage(
          "Earlier evidence: " + "measured results ".repeat(150),
        );
      if (ordinaryRequests === 2)
        return fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "maximum context length exceeded",
        });
      if (ordinaryRequests === 3)
        return fauxAssistantMessage("Recovered after compaction.");
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Authentication failed permanently",
      });
    }),
  );
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const config = mergeConfig().effective;
  config.roles.worker = { model: "faux/test", thinkingLevel: "off" };
  const activityStates: boolean[] = [];
  const handle = await createResearchSession({
    role: "worker",
    onActivityChange: (active) => activityStates.push(active),
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt: "Preserve measured experiment evidence.",
    modelRuntime: runtime,
  });
  const failures: Error[] = [];
  let intermediateError = false,
    recoveredCompaction = false,
    settledCount = 0;
  const unsubscribe = handle.session.subscribe((event) => {
    if (
      event.type === "agent_end" &&
      !event.willRetry &&
      event.messages.some(
        (message) =>
          message.role === "assistant" && message.stopReason === "error",
      )
    )
      intermediateError = true;
    if (
      event.type === "compaction_end" &&
      event.reason === "overflow" &&
      event.result
    )
      recoveredCompaction = true;
    if (event.type === "agent_settled") settledCount++;
    const failure = settledRoleError(event, handle.session);
    if (failure) failures.push(failure);
  });
  try {
    await handle.session.prompt(
      "Earlier discussion " + "context to summarize ".repeat(200),
    );
    await handle.session.prompt("Continue the research.");
    expect(intermediateError).toBe(true);
    expect(recoveredCompaction).toBe(true);
    expect(settledCount).toBe(2);
    expect(ordinaryRequests).toBe(3);
    expect(summaryRequests).toBeGreaterThan(0);
    expect(failures).toEqual([]);
    expect(activityStates).toEqual([true, false, true, false]);
    expect(JSON.stringify(handle.session.messages)).toContain(
      "Recovered after compaction.",
    );
    await handle.session.prompt(
      "Now encounter an unrecoverable provider error.",
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toContain("Authentication failed permanently");
  } finally {
    unsubscribe();
    await handle.dispose();
  }
}, 15000);

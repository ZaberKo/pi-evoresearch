import { expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s records initialization summary usage in native metadata and survives reopening",
  async (role) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
      tokensPerSecond: Infinity,
    });
    const summary = {
      ...fauxAssistantMessage("Inherited summary"),
      usage: {
        input: 100,
        output: 20,
        cacheRead: 50,
        cacheWrite: 10,
        totalTokens: 180,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    fake.setResponses([
      summary,
      fauxAssistantMessage("Ready ".repeat(300)),
      fauxAssistantMessage("Second reply"),
      summary,
    ]);
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const summaryCall = vi.spyOn(runtime, "streamSimple");
    const roleConfig = structuredClone(config);
    roleConfig.roles.reviewer.compaction = {
      reserveTokens: 640,
      keepRecentTokens: 64,
    };
    const fixed = reference(source(root));
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config: roleConfig,
      modelRuntime: runtime,
      initialPrompt: "Current assignment",
      ...(role === "worker"
        ? { parentRef: fixed }
        : role === "reviewer"
          ? { researcherSessionSnapshot: fixed }
          : { refreshSource: fixed }),
    });
    const path = handle.manager.getSessionFile()!;
    try {
      const request = summaryCall.mock.calls[0]![1];
      expect(request.messages.map((message) => message.role)).toEqual([
        "system",
        "user",
      ]);
      expect(contentText(request.messages[0]!.content)).toContain(
        "You are a context summarization assistant.",
      );
      const prompt = contentText(request.messages[1]!.content);
      expect(prompt).toContain("<conversation>");
      expect(prompt).toContain("## Goal");
      expect(prompt).toContain("Additional focus:");
      expect(prompt).toContain(
        {
          researcher:
            "This summary lets the Researcher continue directing the research.",
          worker: "child Worker that will receive a separate assignment",
          reviewer: "Reviewer that will receive a separate review task",
        }[role],
      );
      const records = () =>
        handle.manager.getEntries().filter((entry) => entry.type === "usage");
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({
        kind: "research_summary",
        usage: (await summaryCall.mock.results[0]!.value.result()).usage,
      });
      expect(
        JSON.stringify(handle.manager.buildSessionContext().messages),
      ).not.toContain("research_summary");
      await handle.session.prompt("Continue " + "evidence ".repeat(200));
      if (role === "researcher") {
        await handle.session.prompt("Another turn before compact");
        await handle.session.compact("Preserve LATENCY_DECISION");
        const compactRequest = summaryCall.mock.calls.at(-1)![1];
        const compactPrompt = contentText(
          compactRequest.messages.find((message) => message.role === "user")!
            .content,
        );
        expect(compactPrompt).toContain("<previous-summary>");
        expect(compactPrompt).toContain(
          "Additional focus: This summary lets the Researcher",
        );
        expect(compactPrompt.endsWith("Preserve LATENCY_DECISION")).toBe(true);
        expect(records()).toHaveLength(2);
        // The same cost is not also attached to the compaction record.
        expect(
          handle.manager
            .getEntries()
            .filter((entry) => entry.type === "compaction")
            .every((entry) => !entry.usage),
        ).toBe(true);
      }
    } finally {
      await handle.dispose();
    }
    const restored = SessionManager.open(path);
    expect(
      restored.getEntries().filter((entry) => entry.type === "usage"),
    ).toHaveLength(role === "researcher" ? 2 : 1);
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[0].type).toBe("session");
    expect(lines.filter((entry) => entry.type === "session")).toHaveLength(1);
  },
);

import { expect, it } from "vitest";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { usageScopeType } from "../../src/pi/usage.js";
import {
  xmlText,
  researcherInitialMessage,
  researcherContinuationMessage,
} from "../../src/roles/prompts.js";
import { researchFixture } from "../support/research.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it.each(["new", "reload", "refresh"] as const)(
  "%s keeps historical summaries separate from the complete framework input",
  async (mode) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const research = {
      ...researchFixture(root),
      startup_input: "START_ONLY_INPUT",
    };
    mkdirSync(research.directory, { recursive: true });
    const handoff = join(research.directory, "researcher_handoff.md");
    writeFileSync(handoff, "HANDOFF_BODY_READ_ON_DEMAND");
    const snapshot = { research, workers: [] };
    const original = SessionManager.create(root, join(root, "original"));
    original.appendMessage({
      role: "user",
      content: "OLD_RAW_DIALOGUE",
      timestamp: Date.now(),
    });
    original.appendMessage(fauxAssistantMessage("Old findings"));
    let modelContext = "";
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([
      (context) => {
        modelContext = JSON.stringify(context.messages);
        return fauxAssistantMessage("Research continues");
      },
    ]);
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: researcherInitialMessage(
        snapshot,
        mode === "reload" ? "RELOAD_ONLY_NOTICE" : undefined,
      ),
      continuationPrompt: () => researcherContinuationMessage(snapshot),
      sessionRef: mode === "refresh" ? reference(original) : undefined,
      refreshSource: mode === "reload" ? reference(original) : undefined,
      modelRuntime: runtime,
      summarize: async () => "HISTORY_ONLY_SUMMARY",
    });
    try {
      const input =
        mode === "refresh"
          ? await handle.refreshWhenIdle()
          : handle.initialPrompt;
      expect(input).toContain(handoff);
      expect(input).not.toContain("HANDOFF_BODY_READ_ON_DEMAND");
      expect(input).not.toContain("HISTORY_ONLY_SUMMARY");
      expect(input.includes("START_ONLY_INPUT")).toBe(mode !== "refresh");
      expect(input.includes("RELOAD_ONLY_NOTICE")).toBe(mode === "reload");
      expect(input).not.toContain("<reload_notice>");
      if (mode === "reload") {
        expect(input.startsWith("RELOAD_ONLY_NOTICE\n\n")).toBe(true);
        expect(input).not.toContain("then begin directing the research");
      }
      if (mode !== "refresh") {
        expect(input.indexOf("<user_message>")).toBeGreaterThan(0);
        expect(input.indexOf("<user_message>")).toBeLessThan(
          input.indexOf("Research instructions:"),
        );
      } else expect(input).not.toContain("<user_message>");
      expect(input.split("Research instructions:")).toHaveLength(2);
      expect(input).not.toContain("In-progress Workers");
      await handle.promptWhenReady(input);
      expect(fake.state.callCount).toBe(1);
      const compactions = handle.manager
        .getEntries()
        .filter((entry) => entry.type === "compaction");
      expect(compactions.map((entry) => entry.summary)).toEqual(
        mode === "new" ? [] : ["HISTORY_ONLY_SUMMARY"],
      );
      expect(modelContext).toContain(handoff);
      expect(modelContext.includes("<summary>")).toBe(mode !== "new");
      expect(modelContext).not.toContain("OLD_RAW_DIALOGUE");
      const history = readFileSync(handle.sessionRef().file_path, "utf8");
      expect(history.includes("OLD_RAW_DIALOGUE")).toBe(mode === "refresh");
    } finally {
      await handle.dispose();
    }
  },
);

it.each([
  ["researcher", false],
  ["researcher", true],
  ["worker", false],
  ["worker", true],
] as const)(
  "%s sends its task and start instruction in one native user message (inherited=%s)",
  async (role, inherited) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const parent = SessionManager.create(root, join(root, "parent"));
    parent.appendMessage({
      role: "user",
      content: "Parent implementation discussion",
      timestamp: Date.now(),
    });
    parent.appendMessage(fauxAssistantMessage("Parent findings"));
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const startupInput = '先调查 "A"。\n<x> & C:\\data';
    let receivedMessages: unknown;
    fake.setResponses([
      (context) => {
        receivedMessages = context.messages;
        return fauxAssistantMessage("Ready");
      },
    ]);
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const initialPrompt =
      role === "researcher"
        ? researcherInitialMessage(
            {
              research: {
                ...researchFixture(root),
                startup_input: startupInput,
              },
              workers: [],
            },
            "Startup note <x> & details",
          )
        : "CURRENT TASK\n\nBegin working on this task.";
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt,
      parentRef: inherited && role === "worker" ? reference(parent) : undefined,
      refreshSource:
        inherited && role === "researcher" ? reference(parent) : undefined,
      summarize: async () => "Parent implementation summary",
      modelRuntime: runtime,
    });
    try {
      expect(JSON.stringify(handle.session.state.messages)).not.toContain(
        "CURRENT TASK",
      );
      expect(handle.initialPrompt).toContain(initialPrompt);
      if (role === "researcher")
        expect(
          handle.initialPrompt.startsWith("Startup note <x> & details\n\n"),
        ).toBe(true);
      await handle.promptWhenReady(handle.initialPrompt);
      expect(fake.state.callCount).toBe(1);
      if (role === "researcher")
        expect(JSON.stringify(receivedMessages)).toContain(
          JSON.stringify(xmlText(startupInput)).slice(1, -1),
        );
      const branch = handle.manager.getBranch();
      const scope = branch.findIndex(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === usageScopeType &&
          (entry.data as { session_id?: string }).session_id ===
            handle.manager.getSessionId(),
      );
      expect(scope).toBeGreaterThanOrEqual(0);
      const own = branch.slice(scope + 1);
      const users = own.filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      );
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        message: { content: [{ type: "text", text: handle.initialPrompt }] },
      });
      expect(own.some((entry) => entry.type === "custom_message")).toBe(false);
      const compact = own.find((entry) => entry.type === "compaction");
      if (inherited) {
        expect(compact).toBeDefined();
        expect(compact).toMatchObject({
          firstKeptEntryId: compact!.id,
          summary: "Parent implementation summary",
        });
        const context = JSON.stringify(
          handle.manager.buildSessionContext().messages,
        );
        expect(context).toContain("Parent implementation summary");
        expect(context).not.toContain("Parent implementation discussion");
        if (role === "worker")
          expect(
            readFileSync(handle.sessionRef().file_path, "utf8"),
          ).not.toContain("Parent implementation discussion");
      } else expect(compact).toBeUndefined();
      if (role === "worker" && inherited) {
        const saved = handle.sessionRef();
        await handle.dispose();
        unlinkSync(parent.getSessionFile()!);
        const reopened = await createResearchSession({
          role: "worker",
          cwd: root,
          configRoot: root,
          agentDir,
          config,
          initialPrompt,
          sessionRef: saved,
          parentRef: reference(parent),
          modelRuntime: runtime,
          summarize: async () => {
            throw new Error("Resume must not summarize the parent again");
          },
        });
        try {
          expect(reopened.manager.getSessionId()).toBe(saved.session_id);
          expect(JSON.stringify(reopened.session.messages)).toContain(
            "Parent implementation summary",
          );
          expect(JSON.stringify(reopened.session.messages)).toContain(
            "CURRENT TASK",
          );
          expect(fake.state.callCount).toBe(1);
        } finally {
          await reopened.dispose();
        }
      }
    } finally {
      await handle.dispose();
    }
  },
);

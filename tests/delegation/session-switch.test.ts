import { join } from "node:path";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { createSubagentExtension } from "../../packages/subagents/src/index.js";
import {
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const temp = useContextDirectories("pi-switch-");

it.each(["new", "fork", "resume", "compact"])(
  "keeps children running through /%s and wakes only the original session once",
  async (command) => {
    const cwd = temp();
    const agentDir = join(cwd, "agent"),
      sessions = join(agentDir, "sessions");
    const original = SessionManager.create(cwd, sessions);
    if (command === "compact")
      original.appendMessage({
        role: "user",
        content: "Prior context. ".repeat(400),
        timestamp: Date.now(),
      });
    const other = SessionManager.create(cwd, sessions);
    other.appendMessage({
      role: "user",
      content: "Other session",
      timestamp: Date.now(),
    });
    const fake = fauxProvider({
      provider: "local",
      models: [{ id: "model", contextWindow: 65000 }],
      tokensPerSecond: Infinity,
    });
    const modelRuntime = await createContextRuntime(agentDir, fake.provider);
    let release!: () => void;
    const barrier = new Promise<void>((done) => {
      release = done;
    });
    let file = "";
    fake.setResponses([
      reply(
        call("subagent_spawn", {
          task: "Inspect history",
          description: "Inspect",
        }),
        { stopReason: "toolUse" },
      ),
      ...Array.from(
        { length: 3 },
        () => async (ctx: { messages: readonly unknown[] }) => {
          const context = JSON.stringify(ctx.messages);
          if (context.includes("<subagent_context>")) {
            await barrier;
            return reply("child finished");
          }
          return reply(
            context.includes("child finished") ? "acknowledged" : "waiting",
          );
        },
      ),
    ]);

    const completeHelper = async () => {
      release();
      await vi.waitFor(
        () => expect(readFileSync(file, "utf8")).toContain("subagent.pending"),
        { timeout: 5000 },
      );
    };

    const runtime = await createAgentSessionRuntime(
      async ({ sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({
          cwd,
          agentDir,
          modelRuntime,
          settingsManager: SettingsManager.inMemory({
            compaction: { keepRecentTokens: 12 },
          }),
          resourceLoaderOptions: {
            noExtensions: true,
            noThemes: true,
            noSkills: true,
            noPromptTemplates: true,
            noContextFiles: true,
            extensionFactories: [
              (pi) => {
                pi.on("session_before_compact", async ({ preparation }) => {
                  await completeHelper();
                  expect(completed()).toHaveLength(0);
                  return {
                    compaction: {
                      summary: "Helper still pending",
                      firstKeptEntryId: preparation.firstKeptEntryId,
                      tokensBefore: preparation.tokensBefore,
                    },
                  };
                });
              },
              createSubagentExtension({
                agentDir,
                onSession: (log) => {
                  file = log.getSessionFile()!;
                },
              }),
            ],
          },
        });
        return {
          ...(await createAgentSessionFromServices({
            services,
            model: fake.getModel(),
            sessionManager,
            sessionStartEvent,
          })),
          services,
          diagnostics: services.diagnostics,
        };
      },
      { cwd, agentDir, sessionManager: original },
    );
    runtime.setRebindSession((session) => session.bindExtensions({}));
    await runtime.session.bindExtensions({});
    const completed = () =>
      runtime.session.sessionManager
        .getBranch()
        .filter(
          (e) =>
            e.type === "custom_message" &&
            e.customType === "subagent.completion",
        );
    try {
      await runtime.session.prompt("Start a helper");
      expect(runtime.session.getLastAssistantText()).toBe("waiting");
      expect(file).toBeTruthy();
      const originalPath = runtime.session.sessionFile!;
      if (command === "compact") {
        await runtime.session.compact();
      } else {
        if (command === "new") await runtime.newSession();
        if (command === "resume")
          await runtime.switchSession(other.getSessionFile()!);
        if (command === "fork")
          await runtime.fork(original.getLeafId()!, { position: "at" });
        expect(runtime.session.sessionFile).not.toBe(originalPath);
        await completeHelper();
        expect(completed()).toHaveLength(0);
        expect(readFileSync(originalPath, "utf8")).not.toContain(
          "child finished",
        );
        await runtime.switchSession(originalPath);
      }
      await vi.waitFor(() =>
        expect(runtime.session.getLastAssistantText()).toBe("acknowledged"),
      );
      await runtime.session.waitForIdle();
      expect(completed()).toHaveLength(1);
      await runtime.newSession();
      await runtime.switchSession(originalPath);
      await new Promise<void>((done) => setImmediate(done));
      expect(completed()).toHaveLength(1);
      expect(fake.state.callCount).toBe(4);
    } finally {
      release();
      await runtime.dispose();
    }
  },
);

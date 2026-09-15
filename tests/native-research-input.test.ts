import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { researchInputGuard, submitResearchInput } from "../src/pi/ui.js";
import type { ResearchSession } from "../src/pi/session.js";

it("native Pi runs input hooks once before rejecting unhandled slash commands, without changing ordinary input", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-native-input-"));
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 1024 }],
    tokensPerSecond: Infinity,
  });
  const received: string[] = [];
  const hooked: string[] = [];
  let registered = 0;
  fake.setResponses([
    (context) => {
      received.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("transformed done");
    },
    (context) => {
      received.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("ordinary done");
    },
  ]);
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(root, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const plugin = (pi: ExtensionAPI) => {
    pi.registerCommand("registered", {
      description: "Native command",
      handler: async () => {
        registered++;
      },
    });
    pi.on("input", (event) => {
      hooked.push(event.text);
      if (event.text === "/handled") return { action: "handled" };
      if (event.text === "/rewrite")
        return { action: "transform", text: "TRANSFORMED REQUEST" };
    });
  };
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [plugin, researchInputGuard],
  });
  await loader.reload();
  const manager = SessionManager.inMemory(root);
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    modelRuntime: runtime,
    model: fake.getModel(),
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager: manager,
    noTools: "all",
  });
  await session.bindExtensions({});
  const handle = {
    session,
    loader,
    manager,
    syncModel: async () => {},
    promptWhenReady: session.prompt.bind(session),
    compactWhenIdle: session.compact.bind(session),
  } as unknown as ResearchSession;
  try {
    const accepted = vi.fn();
    await submitResearchInput(handle, "/handled", "queue", accepted);
    expect(accepted).toHaveBeenCalledOnce();
    expect(fake.state.callCount).toBe(0);
    await submitResearchInput(handle, "/registered", "queue");
    expect(registered).toBe(1);
    expect(hooked).not.toContain("/registered");
    await submitResearchInput(handle, "/rewrite", "queue");
    expect(hooked.filter((text) => text === "/rewrite")).toHaveLength(1);
    expect(hooked).not.toContain("TRANSFORMED REQUEST");
    expect(received[0]).toContain("TRANSFORMED REQUEST");
    expect(received[0]).not.toContain("/rewrite");
    const rejected = vi.fn();
    await expect(
      submitResearchInput(handle, "/model", "queue", rejected),
    ).rejects.toThrow("Unsupported command");
    await expect(
      submitResearchInput(handle, "/unknown", "queue"),
    ).rejects.toThrow("Unsupported command");
    expect(rejected).not.toHaveBeenCalled();
    expect(fake.state.callCount).toBe(1);
    // Guard is scoped to panel submissions, not other native session callers.
    await session.prompt("/ordinary-text");
    expect(fake.state.callCount).toBe(2);
    expect(received[1]).toContain("/ordinary-text");
  } finally {
    await session.abort();
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

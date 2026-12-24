import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import backgroundBash, {
  backgroundReceipts,
} from "@zaberchann/pi-background-bash";

it("runs the standalone Pi extension, reports pending work to its session and delivers one completion", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-background-bash-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
  vi.stubEnv("LC_ALL", "C");
  const manager = SessionManager.inMemory(cwd);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(cwd, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  // The trusted parent delegated a different working directory. The child
  // must keep Pi's inherited shell and prefix, even with local overrides.
  await mkdir(join(cwd, ".pi"));
  await writeFile(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({
      shellPath: join(cwd, "nonexistent-shell"),
      shellCommandPrefix: "export TEST_SOURCE=directory",
    }),
  );
  const settings = SettingsManager.inMemory(
    { shellCommandPrefix: "export TEST_SOURCE=session" },
    { projectTrusted: true },
  );
  const events = createEventBus();
  const query = (sessionId: string) => {
    let busy: boolean | undefined;
    events.emit("background_bash.query", {
      sessionId,
      respond: ({ hasWork }: { hasWork: boolean }) => {
        busy = hasWork;
      },
    });
    return busy;
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: settings,
    eventBus: events,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [backgroundBash],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime: runtime,
    model: fake.getModel(),
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager: manager,
  });
  const id = manager.getSessionId();
  try {
    await session.bindExtensions({});
    expect(
      session.getToolDefinition("background_bash")!.parameters,
    ).not.toHaveProperty("properties.evaluation");
    for (const name of ["background_bash", "bash_job"]) {
      expect(session.getActiveToolNames()).toContain(name);
      expect(session.getCallableToolNames()).not.toContain(name);
    }
    expect(query("unrelated")).toBeUndefined();
    expect(query(id)).toBe(false);
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("background_bash", {
          command:
            'while [ ! -f ready ]; do sleep 0.05; done; printf "%s" "$TEST_SOURCE"',
          description: "Check environment",
          timeout: 10,
          wait: 0,
        }),
        { stopReason: "toolUse" },
      ),
      async () => {
        expect(query(id)).toBe(true);
        await writeFile(join(cwd, "ready"), "");
        return fauxAssistantMessage("Waiting.");
      },
      fauxAssistantMessage("Received."),
    ]);
    await session.prompt("Run a task.");
    await vi.waitFor(() => expect(fake.state.callCount).toBe(3), {
      timeout: 5000,
    });
    await vi.waitFor(() => expect(query(id)).toBe(false));
    const entries = manager.getBranch();
    const notices = entries.filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "background_bash.completion",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      content: expect.stringContaining("Description: Check environment"),
    });
    expect(backgroundReceipts(manager).size).toBe(1);
    const message = entries.find(
      (entry) =>
        entry.type === "message" && entry.message.role === "toolResult",
    );
    if (message?.type !== "message" || message.message.role !== "toolResult")
      throw new Error("Missing shell result");
    expect(JSON.stringify(message.message.content)).not.toMatch(
      /Description:|Working directory:/,
    );
    const { job } = message.message.details as { job: { log: string } };
    expect(await readFile(job.log, "utf8")).toBe("session");
  } finally {
    await session.abort();
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
  expect(query(id)).toBeUndefined();
});

it("recognizes old and current background receipts without acknowledging unrelated messages", () => {
  const manager = SessionManager.inMemory();
  for (const [type, id] of [
    ["evoresearch-background-jobs", "old"],
    ["background_bash.completion", "new"],
    ["unrelated", "no"],
  ] as const)
    manager.appendCustomMessageEntry(type, "", true, {
      background_receipts: [id],
    });
  expect(backgroundReceipts(manager)).toEqual(new Set(["old", "new"]));
});

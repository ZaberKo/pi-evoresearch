import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runRole } from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import { reference } from "../../src/pi/context.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
import { researcherContextKey } from "../../src/supervisor/researcher-context.js";
import { supervisorFixture, deferred } from "../support/supervisor.js";
import { subagentsPackagePath } from "../support/research-session.js";

it("unpauses a saved research while its original reload initialization is waiting to summarize", async () => {
  let runtime!: ModelRuntime;
  let work: Promise<void> | undefined;
  const launched: string[] = [];
  const handles: sessions.ResearchSession[] = [];
  const initializing = deferred<void>();
  const f = await supervisorFixture({
    runRole: async (options) => {
      launched.push(options.nonce);
      work = runRole({
        ...options,
        modelRuntime: runtime,
        onSession: (handle) => {
          if (handle) handles.push(handle);
        },
      });
      await work;
    },
  });
  await mkdir(f.s.directory, { recursive: true });
  await writeFile(
    join(f.root, "agent", "settings.json"),
    JSON.stringify({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
  );
  const prior = SessionManager.create(f.s.directory, join(f.root, "prior"));
  prior.appendMessage({
    role: "user",
    content: "Prior research task",
    timestamp: Date.now(),
  });
  prior.appendMessage(fauxAssistantMessage("Prior completed findings"));
  f.store.mutate(f.s.research_id, "paused_reload", (m) => {
    m.research.status = "paused";
    m.research.pause_reason = "user";
    m.research.researcher_status = "starting";
    m.research.last_error = null;
    m.research.researcher_session = null;
    m.research.config.effective.roles.researcher = {
      model: "faux/test",
      thinkingLevel: "off",
    };
    f.store.saveWorker(m, { ...f.w, status: "failed" });
  });
  f.store.setMetadata(researcherContextKey(f.s.research_id), {
    request_id: "paused-reload",
    kind: "reload",
    source: reference(prior),
  });
  runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(f.root, "agent", "auth.json"),
    refreshOnCreate: false,
  });
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  runtime.registerNativeProvider(fake.provider);
  fake.setResponses([
    fauxAssistantMessage("Reloaded summary sentinel"),
    fauxAssistantMessage("Current findings reviewed"),
  ]);
  const create = sessions.createResearchSession;
  vi.spyOn(sessions, "createResearchSession").mockImplementation((options) => {
    initializing.resolve();
    return create({
      ...options,
      additionalExtensionPaths: [subagentsPackagePath],
      extensionFactories: [
        ...(options.extensionFactories ?? []),
        runtimeBridge,
      ],
    });
  });
  let dispatch = Promise.resolve();
  const pump = setInterval(() => {
    dispatch = dispatch.then(async () => {
      for (const item of f.store.pending(f.s.research_id, "supervisor")) {
        try {
          f.store.finish(
            item.id,
            await f.internal.dispatch(
              item.id,
              item.method,
              JSON.parse(item.args),
            ),
          );
        } catch (error) {
          f.store.finish(
            item.id,
            null,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    });
  }, 5);
  f.onCleanup(async () => {
    clearInterval(pump);
    await dispatch;
  });
  await f.internal.launch("researcher");
  try {
    await initializing.promise;
    expect(fake.state.callCount).toBe(0);
    expect(f.supervisor.service.research()).toMatchObject({
      status: "paused",
      researcher_status: "starting",
    });
    expect(() =>
      f.supervisor.service.resume("unpause-initialization"),
    ).not.toThrow();
    expect(() => f.supervisor.service.resume("duplicate-unpause")).toThrow(
      "already running",
    );
    await vi.waitFor(() => expect(fake.state.callCount).toBe(2));
    await handles[0]!.session.waitForIdle();
    expect(launched).toHaveLength(1);
    expect(handles).toHaveLength(1);
    expect(JSON.stringify(handles[0]!.session.messages)).toContain(
      "Reloaded summary sentinel",
    );
    expect(
      handles[0]!.manager.getEntries().filter((e) => e.type === "compaction"),
    ).toHaveLength(1);
    expect(
      handles[0]!.manager
        .getEntries()
        .filter((e) => e.type === "message" && e.message.role === "user"),
    ).toHaveLength(1);
    expect(f.supervisor.service.research()).toMatchObject({
      status: "running",
      pause_reason: null,
    });
  } finally {
    f.supervisor.stop();
    await work?.catch(() => undefined);
  }
});

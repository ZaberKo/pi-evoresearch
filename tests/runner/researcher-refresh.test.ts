import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runRole } from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
import { supervisorFixture, deferred } from "../support/supervisor.js";
import { subagentsPackagePath } from "../support/research-session.js";

it("refreshes in place and receives notifications saved during the summary", async () => {
  const summarizing = deferred<void>(),
    release = deferred<void>();
  const handles: sessions.ResearchSession[] = [];
  const launches: string[] = [];
  const reset = vi.fn();
  let roleWork: Promise<void> | undefined;
  let runtime!: ModelRuntime;
  const f = await supervisorFixture({
    runRole: async (options) => {
      launches.push(options.nonce);
      roleWork = runRole({
        ...options,
        onContextReset: reset,
        modelRuntime: runtime,
        onSession: (handle) => {
          if (handle) handles.push(handle);
        },
      });
      await roleWork;
    },
  });
  f.onCleanup(() => release.resolve());
  await mkdir(f.s.directory, { recursive: true });
  f.store.mutate(f.s.research_id, "configure_fixture", (m) => {
    m.research.config.effective.roles.researcher = {
      model: "faux/test",
      thinkingLevel: "off",
    };
    f.store.saveWorker(m, { ...f.w, status: "failed" });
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
    fauxAssistantMessage(
      fauxToolCall("refresh_researcher", {
        handoff: "# Preserve these findings",
      }),
      { stopReason: "toolUse" },
    ),
    (context) => {
      const text = JSON.stringify(context.messages);
      expect(text).toContain("Refreshed summary sentinel");
      expect(text).not.toContain('"toolName":"refresh_researcher"');
      expect(text).toContain("Worker result arrived during refresh");
      expect(text).not.toContain("New Worker admission was paused");
      return fauxAssistantMessage("All pending notifications handled.");
    },
  ]);
  const create = sessions.createResearchSession;
  vi.spyOn(sessions, "createResearchSession").mockImplementation((options) =>
    create({
      ...options,
      additionalExtensionPaths: [subagentsPackagePath],
      extensionFactories: [
        ...(options.extensionFactories ?? []),
        runtimeBridge,
      ],
      summarize: async (request) => {
        expect(JSON.stringify(request.messages)).toContain(
          "refresh_researcher",
        );
        summarizing.resolve();
        await release.promise;
        return "Refreshed summary sentinel";
      },
    }),
  );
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
    await summarizing.promise;
    const original = handles[0]!.sessionRef();
    f.store.mutate(f.s.research_id, "worker_notification", (m) =>
      f.store.saveMessage(m, {
        research_id: f.s.research_id,
        message_id: "during-refresh",
        role: "researcher",
        worker_id: f.w.worker_id,
        kind: "worker_problem",
        text: "Worker result arrived during refresh",
        mode: "queue",
        created_at: Date.now(),
        acknowledged_at: null,
      }),
    );
    f.supervisor.service.pause();
    release.resolve();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fake.state.callCount).toBe(1);
    expect(
      f.store
        .messages(f.s.research_id, true)
        .map((message) => message.message_id),
    ).toEqual(["during-refresh"]);
    f.supervisor.service.resume("resume-after-refresh");
    await vi.waitFor(() => expect(fake.state.callCount).toBe(2));
    await handles[0]!.session.waitForIdle();
    await vi.waitFor(() =>
      expect(f.store.messages(f.s.research_id, true)).toEqual([]),
    );
    expect(handles).toHaveLength(1);
    expect(reset).toHaveBeenCalled();
    expect(launches).toHaveLength(1);
    expect(handles[0]!.sessionRef()).toMatchObject({
      file_path: original.file_path,
      session_id: original.session_id,
    });
    expect(f.store.getResearch(f.s.research_id)).toMatchObject({
      researcher_refresh_count: 1,
      status: "running",
      researcher_status: "idle",
      last_error: null,
    });
    expect(
      f.store.metadata("runtime:" + f.s.research_id + ":researcher"),
    ).toMatchObject({ nonce: launches[0] });
  } finally {
    release.resolve();
    f.supervisor.stop();
    // Keep the request pump alive until the runner has published its final session.
    await roleWork?.catch(() => undefined);
  }
});

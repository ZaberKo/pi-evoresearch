import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runRole } from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { subagentsPackagePath } from "../support/research-session.js";
import type { SessionRef } from "../../src/protocol/index.js";

it.each([false, true])(
  "resumes a real runner in its original session with recovery notices before the request (queued: %s)",
  async (queued) => {
    let runtime!: ModelRuntime;
    let work: Promise<void> | undefined;
    const handles: sessions.ResearchSession[] = [];
    const f = await supervisorFixture({
      runRole: async (options) => {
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
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        compaction: { enabled: false },
      }),
    );
    f.store.mutate(f.s.research_id, "configure", (m) => {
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
    const error = () =>
      fauxAssistantMessage("partial output", {
        stopReason: "error",
        errorMessage: "429 rate limit exceeded",
      });
    let firstRequestSession: SessionRef | null | undefined;
    const apiErrorReported = deferred<void>();
    const resumedRequest = deferred<void>();
    fake.setResponses([
      () => {
        firstRequestSession = f.store.getResearch(
          f.s.research_id,
        ).researcher_session;
        return error();
      },
      () => {
        if (queued)
          void handles[0]!.session.followUp("Earlier accepted user input");
        return error();
      },
      (context) => {
        const text = JSON.stringify(context.messages);
        expect(text).not.toContain("partial output");
        expect(text.indexOf("Worker outage notification")).toBeGreaterThan(-1);
        expect(text.indexOf("Worker outage notification")).toBeLessThan(
          text.indexOf("Research has resumed"),
        );
        resumedRequest.resolve();
        return fauxAssistantMessage(
          "Continuing from the original conversation.",
        );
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
            if (item.method === "api_error") apiErrorReported.resolve();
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
      await apiErrorReported.promise;
      expect(f.store.getResearch(f.s.research_id).researcher_status).toBe(
        "api_error",
      );
      expect(f.store.getResearch(f.s.research_id).status).toBe("paused");
      expect(fake.state.callCount).toBe(2);
      expect(firstRequestSession?.session_id).toBe(
        handles[0]!.manager.getSessionId(),
      );
      const original = handles[0]!.sessionRef();
      f.store.mutate(f.s.research_id, "notification", (m) =>
        f.store.saveMessage(m, {
          research_id: f.s.research_id,
          message_id: "during-outage",
          role: "researcher",
          worker_id: f.w.worker_id,
          kind: "worker_problem",
          text: "Worker outage notification",
          mode: "queue",
          created_at: Date.now(),
          acknowledged_at: null,
        }),
      );
      f.supervisor.service.resume("resume-outage");
      await resumedRequest.promise;
      expect(fake.state.callCount).toBe(3);
      await handles[0]!.session.waitForIdle();
      expect(handles).toHaveLength(1);
      expect(handles[0]!.sessionRef()).toMatchObject({
        session_id: original.session_id,
        file_path: original.file_path,
      });
      expect(
        handles[0]!.manager.getEntries().filter((e) => e.type === "compaction"),
      ).toHaveLength(0);
      expect(
        handles[0]!.manager
          .getEntries()
          .filter((e) => e.type === "message" && e.message.role === "user"),
      ).toHaveLength(queued ? 2 : 1);
      expect(f.store.getResearch(f.s.research_id).last_error).toBeNull();
    } finally {
      f.supervisor.stop();
      await work?.catch(() => undefined);
    }
  },
);

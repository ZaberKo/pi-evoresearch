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
          async submit(id, method, args) {
            const result = await options.submit(id, method, args);
            if (method === "api_error") {
              // Real IPC crosses an event-loop turn. Do not rely on a synchronous
              // acknowledgement beating Pi's decision to drain its follow-ups.
              await new Promise<void>((resolve) => setImmediate(resolve));
              apiErrorReported.resolve();
            }
            return result;
          },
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
    const resumedRequest = deferred<string>();
    let followUpInput: string | undefined;
    fake.setResponses([
      () => {
        firstRequestSession = f.store.getResearch(
          f.s.research_id,
        ).researcher_session;
        return error();
      },
      async () => {
        if (queued)
          await handles[0]!.session.followUp("Earlier accepted user input");
        return error();
      },
      (context) => {
        resumedRequest.resolve(JSON.stringify(context.messages));
        return fauxAssistantMessage(
          "Continuing from the original conversation.",
        );
      },
      (context) => {
        followUpInput = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("Follow-up answered.");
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
      const resumedInput = await resumedRequest.promise;
      await handles[0]!.session.waitForIdle();
      expect(resumedInput).not.toContain("partial output");
      expect(resumedInput).not.toContain("Earlier accepted user input");
      expect(resumedInput).toContain("Worker outage notification");
      expect(resumedInput.indexOf("Worker outage notification")).toBeLessThan(
        resumedInput.indexOf("Research has resumed"),
      );
      if (queued)
        expect(followUpInput).toContain("Earlier accepted user input");
      else expect(followUpInput).toBeUndefined();
      expect(fake.state.callCount).toBe(queued ? 4 : 3);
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

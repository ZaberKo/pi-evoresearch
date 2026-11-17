import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { reference } from "../../src/pi/context.js";
import * as sessions from "../../src/pi/session.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
import { runRole } from "../../src/runner/main.js";
import { researchTask } from "../../src/task/index.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { subagentsPackagePath } from "../support/research-session.js";

it.each(["empty", "pending", "limits", "dangling"] as const)(
  "reopens the original session with notices before one resume input and defers new notices (%s)",
  async (mode) => {
    const limitsChanged = mode === "limits";
    const hasPending = mode !== "empty";
    let runtime!: ModelRuntime;
    let work: Promise<void> | undefined;
    let handle: sessions.ResearchSession | undefined;
    const f = await supervisorFixture({
      runRole: async (options) => {
        work = runRole({
          ...options,
          modelRuntime: runtime,
          onSession: (value) => {
            if (value) handle = value;
          },
        });
        await work;
      },
    });
    await mkdir(f.s.directory, { recursive: true });
    await writeFile(
      join(f.root, "agent", "settings.json"),
      JSON.stringify({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    const original = SessionManager.create(
      f.s.directory,
      join(f.root, "agent", "sessions"),
    );
    original.appendMessage({
      role: "user",
      content: "Previous research discussion.",
      timestamp: Date.now(),
    });
    original.appendMessage(fauxAssistantMessage("Previous research response."));
    if (mode === "dangling")
      original.appendMessage(
        fauxAssistantMessage(
          fauxToolCall(
            "read",
            { path: "research.md" },
            { id: "interrupted-call" },
          ),
          { stopReason: "toolUse" },
        ),
      );
    const source = reference(original);
    f.store.mutate(f.s.research_id, "configure", (m) => {
      m.research.config.effective.roles.researcher = {
        model: "faux/test",
        thinkingLevel: "off",
      };
      m.research.researcher_session = source;
      m.research.startup_input =
        "Previous startup input must not be appended again";
      m.research.researcher_status = "failed";
      m.research.status = "paused";
      m.research.pause_reason = "researcher_error";
      f.store.saveWorker(m, { ...f.w, status: "failed" });
    });
    const notify = (messageId: string, kind: "worker_problem" | "pause") =>
      f.store.mutate(f.s.research_id, "notification", (m) =>
        f.store.saveMessage(m, {
          research_id: f.s.research_id,
          message_id: messageId,
          role: "researcher",
          worker_id: kind === "worker_problem" ? f.w.worker_id : null,
          kind,
          text: messageId,
          mode: "queue",
          created_at: Date.now(),
          acknowledged_at: null,
        }),
      );
    if (hasPending) {
      notify("Earlier Worker A update", "worker_problem");
      notify("Earlier research notice", "pause");
      notify("Earlier Worker B update", "worker_problem");
    }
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
    const resumedRequest = deferred<Message[]>();
    const lateNoticeRequest = deferred<Message[]>();
    fake.setResponses([
      (context) => {
        resumedRequest.resolve(structuredClone(context.messages));
        return fauxAssistantMessage("Resumed research response.");
      },
      (context) => {
        lateNoticeRequest.resolve(structuredClone(context.messages));
        return fauxAssistantMessage("Late update received.");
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
          (pi) => {
            pi.on("before_agent_start", () => {
              notify("Late Worker update", "worker_problem");
            });
          },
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
    const task = structuredClone(
      researchTask(f.store.getResearch(f.s.research_id)),
    );
    task.limits.max_proposals = 10;
    f.supervisor.service.resume(
      "resume-failed-researcher",
      limitsChanged ? task : undefined,
    );
    expect(f.store.messages(f.s.research_id)).toHaveLength(
      limitsChanged ? 4 : hasPending ? 3 : 0,
    );
    await f.internal.launch("researcher");
    try {
      const messages = await resumedRequest.promise;
      const inputs = messages.filter((message) => message.role === "user");
      expect(inputs).toHaveLength(limitsChanged ? 5 : hasPending ? 4 : 2);
      expect(JSON.stringify(inputs[0])).toContain(
        "Previous research discussion.",
      );
      if (hasPending) {
        expect(JSON.stringify(inputs[1])).toContain("Earlier Worker A update");
        expect(JSON.stringify(inputs[1])).toContain("Earlier Worker B update");
        expect(JSON.stringify(inputs[2])).toContain("Earlier research notice");
      }
      if (limitsChanged)
        expect(JSON.stringify(inputs[3])).toContain(
          "Research limits have changed",
        );
      expect(inputs.at(-1)!.content).toEqual([
        { type: "text", text: "Research has resumed. Continue the research." },
      ]);
      const firstRequest = JSON.stringify(messages);
      expect(firstRequest).not.toContain("Late Worker update");
      expect(firstRequest).not.toContain(
        "Previous startup input must not be appended again",
      );
      const secondRequest = JSON.stringify(await lateNoticeRequest.promise);
      expect(secondRequest).toContain("Resumed research response.");
      expect(secondRequest.indexOf("Late Worker update")).toBeGreaterThan(
        secondRequest.indexOf("Resumed research response."),
      );
      await handle!.session.waitForIdle();
      expect(fake.state.callCount).toBe(2);
      expect(f.store.getResearch(f.s.research_id).last_error).toBeNull();
      expect(handle!.sessionRef()).toMatchObject({
        session_id: source.session_id,
        file_path: source.file_path,
      });
      const entries = handle!.manager.getEntries();
      expect(
        entries.filter((entry) => entry.type === "compaction"),
      ).toHaveLength(0);
      const history = JSON.stringify(entries);
      expect(history.match(/Research has resumed/g)).toHaveLength(1);
      expect(history).not.toContain("Inspect current records");
      expect(history).not.toContain("checking interrupted operations");
      if (mode === "dangling") {
        expect(history).toContain("interrupted-call");
        expect(
          entries.some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "toolResult" &&
              entry.message.toolCallId === "interrupted-call",
          ),
        ).toBe(false);
      }
      await vi.waitFor(() =>
        expect(f.store.messages(f.s.research_id, true)).toHaveLength(0),
      );
    } finally {
      f.supervisor.stop();
      await work?.catch(() => undefined);
    }
  },
);

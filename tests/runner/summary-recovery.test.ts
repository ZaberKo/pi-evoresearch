import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runRole } from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { subagentsPackagePath } from "../support/research-session.js";

it.each(
  (["compact", "refresh"] as const).flatMap((operation) =>
    [false, true].map((correctFirst) => ({ operation, correctFirst })),
  ),
)(
  "resumes an API-suspended $operation in the original runner with a fresh retry budget (correcting=$correctFirst)",
  async ({ operation, correctFirst }) => {
    const correctionOffset = correctFirst ? 1 : 0;
    let runtime!: ModelRuntime;
    let work: Promise<void> | undefined;
    const handles: sessions.ResearchSession[] = [];
    const outages = [deferred<void>(), deferred<void>()];
    let reportedOutages = 0;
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
        compaction: { enabled: false, keepRecentTokens: 64 },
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
    let summaries = 0;
    let ordinary = 0;
    fake.setResponses(
      Array.from({ length: 12 }, () => (context) => {
        if (
          getCurrentSystemPrompt(context.messages)?.startsWith(
            "You are a context summarization assistant.",
          )
        ) {
          summaries++;
          if (correctFirst && summaries === 1)
            return fauxAssistantMessage("TRUNCATED_SUMMARY", {
              stopReason: "length",
            });
          return summaries < 6 + correctionOffset
            ? fauxAssistantMessage("", {
                stopReason: "error",
                errorMessage: "503 service unavailable",
              })
            : fauxAssistantMessage("SUMMARY_RECOVERED");
        }
        ordinary++;
        if (ordinary === 1 && operation === "refresh")
          return fauxAssistantMessage(
            fauxToolCall("refresh_researcher", {
              handoff: "# Preserve the findings",
            }),
            { stopReason: "toolUse" },
          );
        return fauxAssistantMessage("Research findings. ".repeat(200));
      }),
    );
    runtime.registerNativeProvider(fake.provider);
    const request = vi.spyOn(runtime, "streamSimple");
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
            if (item.method === "api_error")
              outages[reportedOutages++]?.resolve();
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
    let compact: Promise<unknown> | undefined;
    try {
      await expect.poll(() => handles.length).toBe(1);
      const handle = handles[0]!;
      if (operation === "compact") {
        await expect.poll(() => ordinary).toBe(1);
        await handle.session.waitForIdle();
        compact = handle.compactWhenIdle();
      }
      const original = handle.sessionRef();
      for (const [index, outage] of outages.entries()) {
        await outage.promise;
        expect(summaries).toBe((index + 1) * 2 + correctionOffset);
        expect(handle.session.isCompacting).toBe(operation === "compact");
        expect(f.store.getResearch(f.s.research_id)).toMatchObject({
          status: "paused",
          researcher_status: "api_error",
        });
        expect(f.store.requestCounts(f.s.research_id)).toEqual([]);
        f.supervisor.service.resume("resume-summary-" + index);
      }
      await compact;
      await expect.poll(() => summaries).toBe(6 + correctionOffset);
      await expect
        .poll(
          () => f.store.getResearch(f.s.research_id).researcher_refresh_count,
        )
        .toBe(operation === "refresh" ? 1 : 0);
      expect(handles).toHaveLength(1);
      expect(handle.sessionRef()).toMatchObject({
        file_path: original.file_path,
        session_id: original.session_id,
      });
      const compactions = handle.manager
        .getEntries()
        .filter((entry) => entry.type === "compaction");
      expect(compactions).toHaveLength(1);
      expect(compactions[0]!.summary).toContain("SUMMARY_RECOVERED");
      expect(compactions[0]!.usage).toBeUndefined();
      expect(
        handle.manager.getEntries().filter((entry) => entry.type === "usage"),
      ).toHaveLength(6 + correctionOffset);
      // Native retries and user-authorized recovery resend the same summary,
      // rather than adding Continue or replaying the refresh tool.
      const summaryCalls = request.mock.calls.filter(([, context]) =>
        getCurrentSystemPrompt(context.messages)?.startsWith(
          "You are a context summarization assistant.",
        ),
      );
      expect(summaryCalls).toHaveLength(6 + correctionOffset);
      const payloads = summaryCalls.map(([, context]) =>
        context.messages.map(
          ({ timestamp: _timestamp, ...message }) => message,
        ),
      );
      expect(payloads.slice(1 + correctionOffset)).toEqual(
        Array.from({ length: 5 }, () => payloads[correctionOffset]),
      );
      if (correctFirst) {
        expect(payloads[1]!.map((message) => message.role)).toEqual([
          "system",
          "user",
          "assistant",
          "user",
        ]);
        expect(payloads[1]!.slice(0, 2)).toEqual(payloads[0]);
        expect(JSON.stringify(handle.manager.getEntries())).not.toContain(
          "TRUNCATED_SUMMARY",
        );
      }
      expect(f.store.getResearch(f.s.research_id).last_error).toBeNull();
    } finally {
      f.supervisor.stop();
      await Promise.allSettled([work, compact]);
    }
  },
);

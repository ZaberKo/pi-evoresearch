import {
  reference,
  completeLaunchSnapshot,
  prepareReviewerBackground,
} from "../../src/pi/context.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import { recordedSessionContext } from "../../src/pi/session-display.js";
import { Store } from "../../src/store/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  durableSessionReference,
  roleMailbox,
  runRole,
} from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import * as background from "../../src/background/extension.js";
import { subagentsPackagePath } from "../support/research-session.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research, SessionRef } from "../../src/protocol/index.js";
import runtimeBridge from "../../src/delegation/runtime-bridge.js";
const roots: string[] = [];
function manager() {
  const root = mkdtempSync(join(tmpdir(), "evo-lifecycle-"));
  roots.push(root);
  return SessionManager.create(root, join(root, "sessions"));
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it.each([
  "stop",
  "paused-stop",
  "model-error",
  "quota-error",
  "model-error-with-cleanup-error",
  "slot-release-error",
])(
  "persists the final native session after %s",
  async (mode) => {
    const interrupted = mode === "stop" || mode === "paused-stop";
    const infrastructureFailed = mode === "slot-release-error";
    const quotaFailure = mode === "quota-error";
    const modelError = infrastructureFailed
      ? "Terminal fixture model failure: HTTP 503"
      : quotaFailure
        ? "Terminal fixture model failure: HTTP 429 quota exhausted"
        : "Terminal fixture model failure";
    const root = mkdtempSync(join(tmpdir(), "evo-final-session-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    if (quotaFailure)
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
        }),
      );
    const store = new Store(join(agentDir, "evoresearch", "state.sqlite"));
    const config = mergeConfig();
    config.effective.roles.researcher = {
      model: "faux/test",
      thinkingLevel: "off",
    };
    const research: Research = {
      ...researchFixtureDocuments({ repo: root }),
      research_id: "abcdefghijkl",
      directory: root,
      created_at: Date.now(),
      state_version: 0,
      status: mode === "paused-stop" ? "paused" : "running",
      pause_reason: mode === "paused-stop" ? "user" : null,
      worker_launches: 0,
      researcher_refresh_count: 0,
      researcher_session: null,
      researcher_status: "idle",
      supervisor_url: null,
      supervisor_instance_id: null,
      supervisor_pid: null,
      supervisor_start_identity: null,
      last_error: null,
      limits: {
        max_concurrent_workers: null,
        max_proposals: null,
        max_walltime: null,
        max_parallel_evaluations: null,
        evaluation_timeout_seconds: null,
      },
      baseline: baselineFixture(root),
      config,
    };
    store.createResearch(research);
    if (infrastructureFailed)
      store.db.exec(
        "CREATE TRIGGER reject_release BEFORE DELETE ON llm_requests WHEN OLD.status='active' BEGIN SELECT RAISE(ABORT, 'release write refused'); END",
      );
    const token = store.issueToken(research.research_id, "researcher");
    store.setMetadata("runtime:" + research.research_id + ":researcher", {
      nonce: "runner-nonce",
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses(
      Array.from({ length: quotaFailure ? 2 : 1 }, () =>
        interrupted
          ? fauxAssistantMessage(fauxToolCall("wait_for_stop", {}), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("Final failure evidence", {
              stopReason: "error",
              errorMessage: modelError,
            }),
      ),
    );
    runtime.registerNativeProvider(fake.provider);
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const originalCreate = sessions.createResearchSession;
    if (mode === "model-error-with-cleanup-error") {
      const createBackground = background.createBackgroundExtension;
      vi.spyOn(background, "createBackgroundExtension").mockImplementation(
        (options) => {
          const jobs = createBackground(options);
          return {
            ...jobs,
            close: async () => {
              await jobs.close();
              throw new Error("Background cleanup failure");
            },
          };
        },
      );
    }
    vi.spyOn(sessions, "createResearchSession").mockImplementation((options) =>
      originalCreate({
        ...options,
        additionalExtensionPaths: [subagentsPackagePath],
        extensionFactories: [
          ...(options.extensionFactories ?? []),
          runtimeBridge,
        ],
        customTools: [
          ...(options.customTools ?? []),
          {
            name: "wait_for_stop",
            label: "Wait",
            description: "Wait for stop",
            parameters: Type.Object({}),
            async execute(_id, _input, signal) {
              await new Promise<void>((resolve) => {
                signal!.addEventListener(
                  "abort",
                  () => setTimeout(resolve, 20),
                  {
                    once: true,
                  },
                );
                toolStarted();
              });
              return {
                content: [
                  {
                    type: "text" as const,
                    text: "Tool stopped with recorded final output",
                  },
                ],
                details: {},
              };
            },
          },
        ],
      }),
    );
    const saved: SessionRef[] = [];
    const failureReports: string[] = [];
    const apiReports: string[] = [];
    let reportApiError!: () => void;
    const apiErrorReported = new Promise<void>((resolve) => {
      reportApiError = resolve;
    });
    const pump = setInterval(() => {
      for (const item of store.pending(research.research_id, "supervisor")) {
        const args = JSON.parse(item.args);
        if (item.method === "session") saved.push(args.session);
        if (item.method === "failed") failureReports.push(args.error);
        if (item.method === "api_error") {
          apiReports.push(args.error);
          store.mutate(research.research_id, "api_fixture", (m) => {
            m.research.researcher_status = "api_error";
            m.research.status = "paused";
            m.research.pause_reason = "researcher_error";
          });
          reportApiError();
        }
        store.finish(item.id, {});
      }
    }, 5);
    const controller = new AbortController();
    let handle: sessions.ResearchSession | undefined;
    let disposed: ReturnType<typeof vi.spyOn> | undefined;
    const role = runRole({
      role: "researcher",
      researchId: research.research_id,
      dbPath: store.path,
      token,
      nonce: "runner-nonce",
      modelRuntime: runtime,
      agentDir,
      signal: controller.signal,
      onSession: (value) => {
        if (value) {
          handle = value;
          disposed = vi.spyOn(value, "dispose");
        }
      },
    });
    // Cancellation can reject an in-flight ordinary RPC; its final save
    // must still reach the Supervisor once the native tool result has settled.
    const outcome = role.catch(() => undefined);
    try {
      if (mode === "paused-stop") {
        await vi.waitFor(() =>
          expect(
            handle?.manager
              .getBranch()
              .some((e) => e.type === "message" && e.message.role === "user"),
          ).toBe(true),
        );
        expect(fake.state.callCount).toBe(0);
        controller.abort();
      } else if (interrupted) {
        await Promise.race([
          started,
          role.then(() => {
            throw new Error(
              "Runner exited before the cancellation probe started.",
            );
          }),
        ]);
        controller.abort();
      } else if (infrastructureFailed) await outcome;
      else {
        await Promise.race([
          apiErrorReported,
          role.then(() => {
            throw new Error("Runner exited before reporting its API error.");
          }),
        ]);
        expect(apiReports).toHaveLength(1);
        expect(failureReports).toEqual([]);
        controller.abort();
      }
      await outcome;
      if (quotaFailure) expect(fake.state.callCount).toBe(2);
      expect(disposed).toHaveBeenCalledOnce();
      expect(saved.length).toBeGreaterThan(0);
      expect(saved.at(-1)?.leaf_id).toBe(handle!.manager.getLeafId());
      expect(saved.at(-1)?.branch_hash).toBe(
        reference(handle!.manager).branch_hash,
      );
      expect(
        recordedSessionContext(
          handle!.manager.getEntries(),
          saved.at(-1)?.leaf_id,
        ),
      ).toMatchObject({
        model: "faux/test",
        thinking_level: "off",
        context_usage: { contextWindow: 64000 },
      });
      if (mode !== "paused-stop")
        expect(JSON.stringify(handle!.manager.getBranch())).toContain(
          interrupted ? "Tool stopped with recorded final output" : modelError,
        );
      if (infrastructureFailed) {
        expect(failureReports).toHaveLength(1);
        expect(failureReports[0]).toContain("release write refused");
        expect(JSON.stringify(handle!.manager.getBranch())).toContain(
          "Failed to release LLM concurrency slot",
        );
        // The owner has been told to close; a failed delete cannot fake release.
        expect(
          store.db.prepare("SELECT status FROM llm_requests").all(),
        ).toEqual([{ status: "active" }]);
      }
    } finally {
      controller.abort();
      await outcome;
      clearInterval(pump);
      store.close();
    }
  },
  15000,
);
describe("native role lifecycle boundaries", () => {
  it("does not acknowledge an inbox entry before Pi creates the native JSONL file", async () => {
    const session = manager();
    const inbox = session.appendCustomMessageEntry(
      "evoresearch-inbox",
      "User steer",
      true,
      { message_ids: ["message-one"] },
    );
    expect(await durableSessionReference(session)).toBeNull();
    session.appendMessage(fauxAssistantMessage("I received the steer."));
    const persisted = await durableSessionReference(session);
    expect(persisted?.leaf_id).toBe(session.getLeafId());
    expect(readFileSync(persisted!.file_path, "utf8")).toContain(inbox);
  });
  it("includes the launch assistant and all real batch results, excluding subsequent dialogue, even with a tiny compact tail", async () => {
    const session = manager();
    session.appendMessage({
      role: "user",
      content: "Explore then propose",
      timestamp: Date.now(),
    });
    session.appendMessage(
      fauxAssistantMessage(
        [
          { type: "text", text: "RESEARCHER_DISPATCH_REASON" },
          fauxToolCall("launch_worker", { assignment: "A" }, { id: "a" }),
          fauxToolCall("launch_worker", {}, { id: "b" }),
        ],
        { stopReason: "toolUse" },
      ),
    );
    const launch = reference(session);
    session.appendMessage({
      role: "toolResult",
      toolCallId: "a",
      toolName: "launch_worker",
      content: [{ type: "text", text: "evidence" }],
      isError: false,
      timestamp: Date.now(),
    });
    const root = roots.at(-1)!;
    expect(completeLaunchSnapshot(launch, root)).toBeNull();
    const last = session.appendMessage({
      role: "toolResult",
      toolCallId: "b",
      toolName: "launch_worker",
      content: [{ type: "text", text: "accepted" }],
      isError: false,
      timestamp: Date.now(),
    });
    session.appendMessage(fauxAssistantMessage("LATER_RESEARCH_MUST_NOT_LEAK"));
    const snapshot = completeLaunchSnapshot(launch, root)!;
    expect(snapshot.leaf_id).toBe(last);
    SessionManager.create(root, join(root, "reviewer"));
    const background = await prepareReviewerBackground({
      source: snapshot,
      cwd: root,
      summarize: async () => "Older research summary",
      keepRecentTokens: 1,
    });
    const context = JSON.stringify(background);
    expect(context).toContain("launch_worker");
    expect(context).toContain("RESEARCHER_DISPATCH_REASON");
    expect(context).toContain("accepted");
    expect(context).toContain("evidence");
    expect(context).not.toContain("LATER_RESEARCH_MUST_NOT_LEAK");
    expect(completeLaunchSnapshot(snapshot, root)).toEqual(snapshot);
  });
  it("keeps Reviewer from consuming Worker compact commands", () => {
    expect(roleMailbox("reviewer", "worker-a")).toBeNull();
    expect(roleMailbox("worker", "worker-a")).toBe("worker-a");
    expect(roleMailbox("researcher")).toBe("researcher");
  });
  it("uses observed helper delivery and native idle instead of an elapsed quiet window", () => {
    const activity = new AssistantActivity(() => undefined);
    expect(activity.ready(true)).toBe(true);
    expect(activity.ready(false)).toBe(false);
    activity.toolCall("agent-call", "subagent", {});
    expect(activity.ready(true)).toBe(false);
    activity.toolResult(
      "agent-call",
      "subagent",
      { mode: "single", runId: "a", results: [{ index: 0, exitCode: 0 }] },
      [],
      false,
    );
    expect(activity.ready(true)).toBe(true);
  });
});

it("closes the role database when startup fails before creating a Session", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-startup-failure-"));
  roots.push(root);
  const closed = vi.spyOn(Store.prototype, "close");
  try {
    await expect(
      runRole({
        role: "researcher",
        researchId: "missing",
        dbPath: join(root, "state.sqlite"),
        token: "explicit-token",
        nonce: "explicit-nonce",
      }),
    ).rejects.toThrow();
    expect(closed).toHaveBeenCalledTimes(1);
  } finally {
    closed.mockRestore();
  }
});

it("rejects implicit environment or argv identity before opening a database", async () => {
  const closed = vi.spyOn(Store.prototype, "close");
  vi.stubEnv("EVORESEARCH_RUNNER_TOKEN", "must-not-be-used");
  try {
    await expect(
      runRole({
        role: "researcher",
        researchId: "missing",
        dbPath: "/must-not-be-opened.sqlite",
        token: "",
        nonce: "",
      }),
    ).rejects.toThrow("provided explicitly");
    expect(closed).not.toHaveBeenCalled();
  } finally {
    closed.mockRestore();
    vi.unstubAllEnvs();
  }
});

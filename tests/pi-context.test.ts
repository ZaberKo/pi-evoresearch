import { ResearchUsageReader } from "../src/server/research-usage.js";
import { sessionUsage } from "../src/pi/usage.js";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { researchSpecFixture } from "../src/dev/fixture-spec.js";
import { researcherMemory } from "../src/roles/prompts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  SessionManager,
  ModelRuntime,
  DefaultResourceLoader,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  Type,
} from "@earendil-works/pi-ai";
import {
  openFixedBranch,
  initializeWorkerContext,
  prepareReviewerBackground,
  initializeRefreshedContext,
  type SummaryRequest,
  reference,
  assertClosedBranch,
  completeLaunchSnapshot,
} from "../src/pi/context.js";
import { modelContextEntries } from "../src/pi/context-entries.js";
import { createResearchSession } from "./support/research-session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../src/delegation/runtime-bridge.js";
import { AssistantActivity } from "../src/delegation/activity.js";
import { roleInstructions } from "../src/roles/prompts.js";
import { fileURLToPath } from "node:url";
import type { FrameworkConfig, SessionRef } from "../src/protocol/index.js";

const roots: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "evoresearch-pi-"));
  roots.push(path);
  return path;
}
afterEach(() => {
  for (const path of roots.splice(0))
    rmSync(path, { recursive: true, force: true });
});
const config: FrameworkConfig = {
  dashboard_ip: "127.0.0.1",
  dashboard_port: 0,
  llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
  roles: {
    researcher: {
      model: "faux/test",
      thinkingLevel: "off",
      compaction: { reserveTokens: 640, keepRecentTokens: 64 },
    },
    worker: {
      model: "faux/test",
      thinkingLevel: "off",
      inheritance_summary_tokens: 512,
    },
    reviewer: { model: "faux/test", thinkingLevel: "off" },
  },
};
function source(cwd: string) {
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Initial research discussion " + "early ".repeat(200),
    timestamp: Date.now(),
  });
  manager.appendMessage(
    fauxAssistantMessage("Earlier decision " + "evidence ".repeat(200)),
  );
  manager.appendMessage({
    role: "user",
    content: "Recent important discussion",
    timestamp: Date.now(),
  });
  manager.appendMessage(
    fauxAssistantMessage("Recent decision retained verbatim"),
  );
  return manager;
}
describe("Pi native context probes", () => {
  it("extracts only the fixed branch and gives a Worker one initial compaction", async () => {
    const root = directory(),
      parent = source(root),
      fixed = reference(parent);
    parent.appendMessage({
      role: "user",
      content: "SECRET FUTURE RESULT",
      timestamp: Date.now(),
    });
    const childDir = join(root, "child-sessions");
    mkdirSync(childDir);
    const child = openFixedBranch(fixed, join(root, "worktree"), childDir);
    expect(child.getSessionId()).not.toBe(parent.getSessionId());
    await initializeWorkerContext({
      manager: child,
      initialPrompt: "Implement new assignment",
      summarize: async () => "Parent code findings",
      summaryTokens: 512,
      facts: "worker=abc metric=0.123456789",
    });
    const disk = readFileSync(child.getSessionFile()!, "utf8");
    expect(disk).not.toContain("SECRET FUTURE RESULT");
    expect(disk).toContain("Recent important discussion");
    const prompt = JSON.stringify(child.buildSessionContext().messages);
    expect(prompt).toContain("Parent code findings");
    expect(prompt).toContain("metric=0.123456789");
    expect(prompt).toContain("Implement new assignment");
    expect(prompt).not.toContain("Recent important discussion");
    expect(
      child.getEntries().filter((e) => e.type === "compaction"),
    ).toHaveLength(1);
  });
  it("Reviewer initializes shared background before the runner submits its review task", async () => {
    const root = directory(),
      parent = source(root),
      out = join(root, "reviewer");
    mkdirSync(out);
    const child = SessionManager.create(root, out);
    const background = await prepareReviewerBackground({
      source: reference(parent),
      cwd: root,
      sessionDir: out,
      summarize: async () => "Earlier research summary",
      summaryTokens: 512,
      keepRecentTokens: 64,
    });
    expect(background.recentConversation).toContain(
      "Recent decision retained verbatim",
    );
    expect(background.summary).toBe("Earlier research summary");
    expect(child.buildSessionContext().messages).toEqual([]);
    expect(JSON.stringify(child.getEntries())).not.toContain(
      "Initial research discussion",
    );
  });
  it("sends fresh, cached and resumed Reviewers only their own system and tool state", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const parent = source(root);
    parent.appendMessage({
      role: "system",
      content: "RESEARCHER_SYSTEM_MUST_NOT_TRANSFER",
      timestamp: Date.now(),
      sections: {
        addendum: "RESEARCHER_ROLE_MUST_NOT_TRANSFER",
        cwd: "RESEARCHER_CWD",
      },
      toolsAdded: [
        {
          name: "launch_worker",
          description: "Researcher-only",
          parameters: { type: "object", properties: {} },
        },
      ],
    });
    const fixed = reference(parent);
    const bytes = readFileSync(fixed.file_path, "utf8");
    const requests: Parameters<typeof getCurrentSystemPrompt>[0][] = [];
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses(
      Array.from({ length: 3 }, () => (context) => {
        requests.push(structuredClone(context.messages));
        return fauxAssistantMessage("REVIEWER_OWN_FINDING");
      }),
    );
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const summarize = vi.fn(async () => "RESEARCHER_BACKGROUND_SUMMARY");
    const roleConfig = structuredClone(config);
    roleConfig.roles.reviewer.compaction = {
      enabled: false,
      keepRecentTokens: 64,
    };
    const saved: ReturnType<typeof reference>[] = [];
    let cached: import("../src/pi/context.js").ReviewerBackground | undefined;
    for (const mode of ["fresh", "cached", "resume"] as const) {
      const task = `<review_task>CHECK_${mode}</review_task>`;
      const handle = await createResearchSession({
        role: "reviewer",
        cwd: root,
        configRoot: root,
        agentDir,
        config: roleConfig,
        modelRuntime: runtime,
        initialPrompt: task,
        systemInstructions: roleInstructions("reviewer"),
        researcherSessionSnapshot: fixed,
        reviewerContext: cached,
        onReviewerContext: (context) => {
          cached = context;
        },
        sessionRef: mode === "resume" ? saved[1] : undefined,
        summarize,
        customTools: [
          {
            name: "review_probe",
            label: "Probe",
            description: "Reviewer probe",
            parameters: Type.Object({}),
            execute: async () => ({
              content: [{ type: "text", text: "ok" }],
              details: {},
            }),
          },
        ],
      });
      try {
        if (mode === "resume") expect(handle.initialPrompt).toBe(task);
        else {
          expect(handle.initialPrompt).toContain("<researcher_context>");
          expect(handle.manager.buildSessionContext().messages).toEqual([]);
          expect(
            handle.manager.getEntries().some((e) => e.type === "compaction"),
          ).toBe(false);
        }
        await handle.promptWhenReady(handle.initialPrompt);
        saved.push(handle.sessionRef());
      } finally {
        await handle.dispose();
      }
    }
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(3);
    for (const messages of requests) {
      expect(getCurrentSystemPrompt(messages)).toContain("# Reviewer");
      expect(JSON.stringify(messages)).not.toContain(
        "RESEARCHER_SYSTEM_MUST_NOT_TRANSFER",
      );
      expect(JSON.stringify(messages)).not.toContain(
        "RESEARCHER_ROLE_MUST_NOT_TRANSFER",
      );
      expect(
        getCurrentTools(messages).some((t) => t.name === "launch_worker"),
      ).toBe(false);
      expect(
        getCurrentTools(messages).some((t) => t.name === "review_probe"),
      ).toBe(true);
      expect(messages.some((m) => m.role === "toolResult")).toBe(false);
    }
    expect(requests[0]!.filter((m) => m.role === "assistant")).toHaveLength(0);
    expect(requests[1]!.filter((m) => m.role === "assistant")).toHaveLength(0);
    expect(JSON.stringify(requests[2])).toContain("REVIEWER_OWN_FINDING");
    expect(requests[2]!.filter((m) => m.role === "user")).toHaveLength(2);
    expect(readFileSync(fixed.file_path, "utf8")).toBe(bytes);
  });
  it.each([false, true])(
    "checks a fresh Reviewer's receiving model capacity (oversized task: %s)",
    async (oversizedTask) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      const fixed = reference(source(root));
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 16384, maxTokens: 2048 }],
        tokensPerSecond: Infinity,
      });
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      const task = oversizedTask
        ? "assignment ".repeat(20000)
        : "<review_task>Commit A: Preserve this complete assignment.</review_task>";
      const summarize = vi.fn(async () => "Condensed research constraints");
      const cache = vi.fn();
      const roleConfig = structuredClone(config);
      roleConfig.roles.reviewer.compaction = { reserveTokens: 640 };
      const creating = createResearchSession({
        role: "reviewer",
        cwd: root,
        configRoot: root,
        agentDir,
        config: roleConfig,
        modelRuntime: runtime,
        initialPrompt: task,
        researcherSessionSnapshot: fixed,
        reviewerContext: {
          summary: "Research goal",
          recentConversation: "quoted researcher reasoning ".repeat(20000),
        },
        onReviewerContext: cache,
        summarize,
      });
      await expect(creating).rejects.toThrow(
        oversizedTask
          ? "Shorten the assignment"
          : "retained conversation and assignment were not truncated",
      );
      expect(summarize).not.toHaveBeenCalled();
      expect(cache).not.toHaveBeenCalled();
    },
  );
  it("loads the actual SDK and enabled subagents package and runs a request through the provider decorator", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([fauxAssistantMessage("Ready")]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    let calls = 0;
    const decorated = new WeakSet<object>();
    const handle = await createResearchSession({
      role: "worker",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "Current assignment",
      modelRuntime: runtime,
      providerGate: (p) => {
        if (decorated.has(p)) return p;
        const wrapper = {
          ...p,
          stream: p.stream.bind(p),
          streamSimple: (...args: Parameters<typeof p.streamSimple>) => {
            calls++;
            return p.streamSimple(...args);
          },
        };
        decorated.add(wrapper);
        return wrapper;
      },
    });
    try {
      expect(
        handle.session.getAllTools().some((t) => t.name === "subagent"),
      ).toBe(true);
      await handle.session.prompt("Proceed with the current assignment.");
      expect(calls).toBe(1);
      const promptEntry = handle.manager
        .getBranch()
        .findLast(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "evoresearch.system_prompt",
        );
      expect(promptEntry).toMatchObject({ data: handle.session.systemPrompt });
      expect(
        JSON.stringify(handle.manager.buildSessionContext().messages),
      ).not.toContain("evoresearch.system_prompt");

      expect(
        handle.manager.getEntries().filter((e) => e.type === "compaction"),
      ).toHaveLength(0);
      expect(readFileSync(handle.sessionRef().file_path, "utf8")).toContain(
        "Current assignment",
      );
    } finally {
      await handle.dispose();
    }
  });
  it("Researcher compact always uses protected custom memory; Reviewer later compact uses Pi default", async () => {
    for (const role of ["researcher", "reviewer"] as const) {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({
          compaction: {
            enabled: true,
            reserveTokens: 512,
            keepRecentTokens: 64,
          },
        }),
      );
      const original = source(root);
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
        tokensPerSecond: Infinity,
      });
      fake.setResponses([fauxAssistantMessage("Native default summary")]);
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      let customCalls = 0;
      const handle = await createResearchSession({
        role,
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "",
        sessionRef: reference(original),
        modelRuntime: runtime,
        factsPrompt:
          researcherMemory({
            task: {
              raw: "# Frozen instructions",
              spec: researchSpecFixture(),
            },
            research: {
              ...researchFixtureDocuments({
                raw: "# Frozen instructions",
                spec: researchSpecFixture(),
              }),
              directory: root,
              baseline: { directory: "/fixture/evo-baseline-abcdef0" },
            },
            workers: [],
            messages: [],
            as_of_seq: 1,
          } as unknown as import("../src/protocol/index.js").Snapshot) +
          "\nEXACT: worker=abc commit=deadbeef loss=0.123456789",
        summarize: async () => {
          customCalls++;
          return "Custom research memory";
        },
      });
      try {
        await handle.compactWhenIdle();
        const latest = handle.manager
          .getEntries()
          .filter((e) => e.type === "compaction")
          .at(-1)!;
        expect(latest.type).toBe("compaction");
        if (latest.type !== "compaction") throw new Error("missing compact");
        if (role === "researcher") {
          expect(customCalls).toBe(1);
          expect(latest.summary).toContain("loss=0.123456789");
          expect(latest.summary).not.toContain("# Frozen instructions");
          expect(latest.summary).toContain("Research instructions:");
          expect(latest.summary).not.toContain(researchSpecFixture().raw);
          expect(fake.state.callCount).toBe(0);
        } else {
          expect(customCalls).toBe(0);
          expect(latest.summary).toContain("Native default summary");
          expect(fake.state.callCount).toBe(1);
        }
        expect(
          JSON.stringify(handle.manager.buildSessionContext().messages),
        ).toContain("Recent decision retained verbatim");
      } finally {
        await handle.dispose();
      }
    }
  });

  it.each([false, true])(
    "the native research-explorer receives queries through the required bridge (async=%s)",
    async (background) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      // There is deliberately no project/global extension installation here.
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 200000, maxTokens: 2048 }],
        tokensPerSecond: Infinity,
      });
      let dispatched = false,
        queryCalls = 0,
        childSawQuery = false,
        childSawBash = false;
      const childPrompts: string[] = [];
      const childContexts: string[] = [];
      fake.setResponses(
        Array.from({ length: 20 }, () => (context) => {
          if (
            (getCurrentSystemPrompt(context.messages) ?? "").includes(
              "You answer one investigation question for the Researcher",
            )
          ) {
            childPrompts.push(getCurrentSystemPrompt(context.messages) ?? "");
            childContexts.push(JSON.stringify(context.messages));
            childSawQuery ||= !!getCurrentTools(context.messages)?.some(
              (tool) => tool.name === "get_worker",
            );
            childSawBash ||= !!getCurrentTools(context.messages)?.some(
              (tool) => tool.name === "bash",
            );
            if (
              !context.messages.some((message) => message.role === "toolResult")
            )
              return fauxAssistantMessage(fauxToolCall("get_worker", {}), {
                stopReason: "toolUse",
              });
            return fauxAssistantMessage(
              "Evidence from the owning research was inspected.",
            );
          }
          if (!dispatched) {
            dispatched = true;
            return fauxAssistantMessage(
              fauxToolCall("subagent", {
                agent: "research-explorer",
                task: "Read earlier experiment evidence with get_worker.",
                model: "faux/test",
                async: background,
              }),
              { stopReason: "toolUse" },
            );
          }
          return fauxAssistantMessage("Research investigation acknowledged.");
        }),
      );
      const unbind = bindRuntime("subagent-probe", {
        providers: [fake.provider],
        queryTools: [
          "list_completed_workers",
          "get_worker",
          "get_result_frontier",
        ].map((name) => ({
          name,
          label: name,
          description: "Read-only research evidence",
          parameters: Type.Object({}),
          execute: async () => {
            queryCalls++;
            return {
              content: [
                { type: "text" as const, text: "research-owned-evidence" },
              ],
              details: {},
            };
          },
        })),
      });
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      let manager: SessionManager | undefined;
      const activity = new AssistantActivity(() => manager);
      const handle = await withRuntimeScope("subagent-probe", () =>
        createResearchSession({
          role: "researcher",
          cwd: root,
          configRoot: root,
          agentDir,
          config,
          initialPrompt: "PRIVATE_OWNER_HISTORY",
          modelRuntime: runtime,
          activity,
        }),
      );
      manager = handle.manager;
      try {
        await handle.session.prompt("Delegate this evidence investigation.");
        await expect.poll(() => queryCalls, { timeout: 20000 }).toBe(1);
        await expect
          .poll(() => activity.ready(handle.session.isIdle), { timeout: 20000 })
          .toBe(true);
        await handle.session.waitForIdle();
        const ownUsage = sessionUsage(
          handle.manager.getSessionId(),
          handle.manager.getEntries(),
        );
        expect(ownUsage.helpers.length).toBeGreaterThan(0);
        const total = await new ResearchUsageReader().read(
          [],
          [handle.manager],
        );
        expect(total.incomplete).toBe(false);
        expect(total.total_tokens).toBeGreaterThan(ownUsage.usage.total_tokens);
        expect(childSawQuery).toBe(true);
        expect(childSawBash).toBe(true);
        expect(
          childPrompts.every(
            (prompt) => !prompt.includes("## Research context"),
          ),
        ).toBe(true);
        expect(
          childContexts.every(
            (history) => !history.includes("PRIVATE_OWNER_HISTORY"),
          ),
        ).toBe(true);
        expect(
          childContexts.some((history) =>
            history.includes("research-owned-evidence"),
          ),
        ).toBe(true);
        if (background)
          expect(
            handle.manager
              .getBranch()
              .some(
                (entry) =>
                  entry.type === "custom_message" &&
                  entry.customType === "subagent-notify",
              ),
          ).toBe(true);
      } finally {
        await handle.dispose();
        unbind();
      }
    },
    30000,
  );

  it("Reviewer summarizes the full effective snapshot even when all dialogue is retained", async () => {
    const root = directory(),
      parent = source(root);
    const keep = parent
      .getBranch()
      .find(
        (e) =>
          e.type === "message" &&
          e.message.role === "user" &&
          e.message.content === "Recent important discussion",
      )!;
    parent.appendCompaction("PREVIOUS COMPACTED KNOWLEDGE", keep.id, 900);
    const out = join(root, "reviewer");
    const child = SessionManager.create(root, out);
    let calls = 0;
    const background = await prepareReviewerBackground({
      source: reference(parent),
      cwd: root,
      sessionDir: out,
      summarize: async (request) => {
        calls++;
        expect(request.conversation).toContain("PREVIOUS COMPACTED KNOWLEDGE");
        expect(request.conversation).toContain("Recent important discussion");
        expect(request.conversation).toContain(
          "Recent decision retained verbatim",
        );
        expect(request.conversation).not.toContain(
          "Initial research discussion",
        );
        return "Merged inherited summary";
      },
      summaryTokens: 512,
      keepRecentTokens: 1000,
    });
    expect(calls).toBe(1);
    expect(background.recentConversation).toContain(
      "Recent important discussion",
    );
    expect(JSON.stringify(background)).not.toContain(
      "Initial research discussion",
    );
    expect(background.summary).toBe("Merged inherited summary");
    const short = SessionManager.create(root, join(root, "short"));
    short.appendMessage({
      role: "user",
      content: "Only recent task",
      timestamp: Date.now(),
    });
    short.appendMessage(fauxAssistantMessage("Recent reply"));
    const recent = await prepareReviewerBackground({
      source: reference(short),
      cwd: root,
      sessionDir: out,
      summarize: async (request) => {
        expect(request.conversation).toContain("Only recent task");
        expect(request.conversation).toContain("Recent reply");
        return "Summary of the entire short discussion";
      },
      summaryTokens: 512,
      keepRecentTokens: 1000,
    });
    expect(recent.recentConversation).toContain("Only recent task");
    expect(recent.summary).toBe("Summary of the entire short discussion");
  });
  it("a failing Researcher summary cancels compact without falling back to generic Pi memory", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const original = source(root);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([fauxAssistantMessage("THIS FALLBACK MUST NEVER RUN")]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "",
      sessionRef: reference(original),
      modelRuntime: runtime,
      summarize: async () => {
        throw new Error("Summary API failed");
      },
    });
    try {
      await expect(handle.compactWhenIdle()).rejects.toThrow();
      expect(fake.state.callCount).toBe(0);
      expect(
        handle.manager.getEntries().filter((e) => e.type === "compaction"),
      ).toHaveLength(0);
    } finally {
      await handle.dispose();
    }
  });
});

describe("Independent Pi recovery and inheritance regression review", () => {
  it("Worker inheritance includes the previous compact summary and all retained tail messages", async () => {
    const root = directory(),
      parent = source(root);
    const keep = parent
      .getBranch()
      .find(
        (e) =>
          e.type === "message" &&
          e.message.role === "user" &&
          e.message.content === "Recent important discussion",
      )!;
    parent.appendCompaction(
      "ESSENTIAL PREVIOUS IMPLEMENTATION KNOWLEDGE",
      keep.id,
      1000,
    );
    parent.appendMessage({
      role: "user",
      content: "New debugging observation after compact",
      timestamp: Date.now(),
    });
    parent.appendMessage(fauxAssistantMessage("Final parent findings"));
    const out = join(root, "child");
    mkdirSync(out);
    const child = openFixedBranch(reference(parent), root, out);
    let input = "";
    await initializeWorkerContext({
      manager: child,
      initialPrompt: "Implement child assignment",
      summarize: async (request) => {
        input = request.conversation;
        return "Combined inheritance memory";
      },
      summaryTokens: 512,
    });
    expect(input).toContain("ESSENTIAL PREVIOUS IMPLEMENTATION KNOWLEDGE");
    expect(input).toContain("Recent important discussion");
    expect(input).toContain("New debugging observation after compact");
    expect(input).not.toContain("Initial research discussion");
    const prompt = JSON.stringify(child.buildSessionContext().messages);
    expect(prompt).toContain("Combined inheritance memory");
    expect(prompt).not.toContain("Recent important discussion");
  });
  it("rejects unfinished tool-call source boundaries but accepts the matching tool result", () => {
    const root = directory(),
      parent = source(root),
      out = join(root, "child");
    mkdirSync(out);
    const call = fauxToolCall("read", { path: "assignment.md" });
    parent.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
    expect(() => openFixedBranch(reference(parent), root, out)).toThrow(
      "unfinished tool interaction",
    );
    parent.appendMessage({
      role: "toolResult",
      toolCallId: call.id,
      toolName: "read",
      content: [{ type: "text", text: "assignment" }],
      isError: false,
      timestamp: Date.now(),
    });
    expect(
      openFixedBranch(reference(parent), root, out).getSessionId(),
    ).not.toBe(parent.getSessionId());
  });
  it("does not rewrite empty or unsupported source files while validating a reference", () => {
    const root = directory(),
      empty = join(root, "empty.jsonl");
    writeFileSync(empty, "");
    expect(() =>
      openFixedBranch(
        {
          file_path: empty,
          session_id: "original",
          leaf_id: "leaf",
          branch_hash: "0".repeat(64),
        },
        root,
        root,
      ),
    ).toThrow("empty");
    expect(readFileSync(empty, "utf8")).toBe("");
    const unsupported = join(root, "unsupported.jsonl");
    const original =
      JSON.stringify({
        type: "session",
        version: 2,
        id: "original",
        cwd: root,
        timestamp: new Date().toISOString(),
      }) + "\n";
    writeFileSync(unsupported, original);
    expect(() =>
      openFixedBranch(
        {
          file_path: unsupported,
          session_id: "original",
          leaf_id: "leaf",
          branch_hash: "0".repeat(64),
        },
        root,
        root,
      ),
    ).toThrow("Unsupported native session format");
    expect(readFileSync(unsupported, "utf8")).toBe(original);
  });
  it("fixed history remains available after the Researcher moves to a different branch", () => {
    const root = directory(),
      parent = source(root),
      fixed = reference(parent),
      branchPoint = parent.getBranch()[0]!.id;
    parent.branch(branchPoint);
    parent.appendMessage(fauxAssistantMessage("A different future branch"));
    const out = join(root, "child");
    mkdirSync(out);
    const child = openFixedBranch(fixed, root, out);
    const disk = readFileSync(child.getSessionFile()!, "utf8");
    expect(disk).toContain("Recent decision retained verbatim");
    expect(disk).not.toContain("A different future branch");
  });
  it("passes a fail-closed role guard to a separately discovered child extension", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    mkdirSync(join(root, ".pi"));
    const extension = fileURLToPath(
      new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
    );
    writeFileSync(
      join(root, ".pi", "settings.json"),
      JSON.stringify({ extensions: [extension] }),
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test" }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("write", {
          path: join(root, "forbidden.txt"),
          content: "should never be written",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Permission respected."),
    ]);
    let guardCalls = 0;
    const unbind = bindRuntime("guard-probe", {
      providers: [fake.provider],
      queryTools: [],
      guard: async () => {
        guardCalls++;
        throw new Error("Reviewer is read only");
      },
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    const loader = new DefaultResourceLoader({ cwd: root, agentDir });
    await withRuntimeScope("guard-probe", () => loader.reload());
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime: runtime,
      model: fake.getModel(),
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(root),
    });
    await session.bindExtensions({});
    try {
      await session.prompt("Attempt a guarded write");
      expect(guardCalls).toBe(1);
      expect(() => readFileSync(join(root, "forbidden.txt"))).toThrow();
      expect(JSON.stringify(session.messages)).toContain(
        "Research scope guard failed",
      );
    } finally {
      await session.abort();
      await session.extensionRunner?.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      session.dispose();
      unbind();
    }
  });
});

describe("Fresh Researcher context", () => {
  it("lets native automatic compact handle an oversized initial context", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const userSettings = JSON.stringify({
      compaction: {
        modelOverrides: {
          "faux/test": { reserveTokens: 640, keepRecentTokens: 64 },
        },
      },
    });
    writeFileSync(join(agentDir, "settings.json"), userSettings);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([fauxAssistantMessage("Research continues")]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const initialPrompt = "Earlier research evidence. ".repeat(4000);
    const summaries: string[] = [];
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt,
      modelRuntime: runtime,
      factsPrompt: "Frozen task and current experiment facts",
      summarize: async (request) => {
        summaries.push(request.conversation);
        return "Earlier conclusions and evidence references";
      },
    });
    try {
      expect(summaries).toHaveLength(0);
      expect(
        handle.session.settingsManager.getCompactionSettings(
          handle.session.model,
        ),
      ).toMatchObject({
        reserveTokens: 640,
        keepRecentTokens: 64,
      });
      expect(JSON.stringify(handle.session.state.messages)).toContain(
        initialPrompt,
      );
      // Give native Pi a recent turn to retain while summarizing the earlier context.
      await handle.session.prompt(
        "Continue the current research using the saved evidence. ".repeat(10),
      );
      expect(summaries.length).toBeGreaterThan(1);
      expect(
        summaries
          .filter((text) => text.includes("Earlier research evidence"))
          .join(""),
      ).toContain(initialPrompt);
      expect(
        handle.manager.getEntries().filter((e) => e.type === "compaction"),
      ).toHaveLength(1);
      const context = JSON.stringify(
        handle.manager.buildSessionContext().messages,
      );
      expect(context).toContain("Earlier conclusions and evidence references");
      expect(context).toContain("Frozen task and current experiment facts");
      expect(context).toContain("Research continues");
      expect(context).not.toContain(initialPrompt);
      expect(readFileSync(handle.sessionRef().file_path, "utf8")).toContain(
        initialPrompt,
      );
      expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(
        userSettings,
      );
    } finally {
      await handle.dispose();
    }
  });
});

describe("Research memory failure diagnostics", () => {
  it("does not count the replaced summary as retained dialogue during repeated compaction", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const original = source(root);
    original.appendCompaction(
      "OLD LARGE SUMMARY ".repeat(2000),
      original.getBranch()[0]!.id,
      12000,
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const summaries: string[] = [];
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "",
      sessionRef: reference(original),
      modelRuntime: runtime,
      summarize: async (request) => {
        summaries.push(request.conversation);
        return "SMALL REPLACEMENT SUMMARY";
      },
    });
    try {
      await handle.compactWhenIdle();
      const context = JSON.stringify(
        handle.manager.buildSessionContext().messages,
      );
      expect(summaries.join("")).toContain("OLD LARGE SUMMARY");
      expect(context).toContain("SMALL REPLACEMENT SUMMARY");
      expect(context).toContain("Recent decision retained verbatim");
      expect(context).not.toContain("OLD LARGE SUMMARY");
      expect(fake.state.callCount).toBe(0);
    } finally {
      await handle.dispose();
    }
  });

  it("preserves the original session when protected facts cannot fit instead of truncating or using default compact", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const original = source(root);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([fauxAssistantMessage("FORBIDDEN DEFAULT FALLBACK")]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const handle = await createResearchSession({
      role: "researcher",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "",
      sessionRef: reference(original),
      modelRuntime: runtime,
      factsPrompt: "Exact evidence ".repeat(10000),
      summarize: async () => "Short discussion summary",
    });
    try {
      await expect(handle.compactWhenIdle()).rejects.toThrow("cancelled");
      expect(fake.state.callCount).toBe(0);
      expect(
        handle.manager.getEntries().some((e) => e.type === "compaction"),
      ).toBe(false);
      const failure = handle.manager
        .getEntries()
        .find(
          (e) =>
            e.type === "custom" &&
            e.customType === "evoresearch-compaction-error",
        );
      expect(JSON.stringify(failure)).toContain(
        "exceed the available model context",
      );
      expect(
        JSON.stringify(handle.manager.buildSessionContext().messages),
      ).toContain("Recent decision retained verbatim");
    } finally {
      await handle.dispose();
    }
  });
});

describe("Fixed branch integrity", () => {
  it("rejects incomplete or malformed recorded hashes without rewriting the source", () => {
    const root = directory();
    const parent = source(root);
    const fixed = reference(parent);
    const before = readFileSync(fixed.file_path, "utf8");
    for (const branch_hash of [undefined, "", "not-a-hash"]) {
      const invalid = { ...fixed, branch_hash } as unknown as SessionRef;
      expect(() => openFixedBranch(invalid, root, root)).toThrow(
        "valid branch hash",
      );
      expect(readFileSync(fixed.file_path, "utf8")).toBe(before);
    }
  });
  it("detects same-ID transcript edits without creating a replacement branch", () => {
    const root = directory(),
      parent = source(root),
      fixed = reference(parent),
      path = parent.getSessionFile()!;
    expect(fixed.branch_hash).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "Recent decision retained verbatim",
        "Changed research decision",
      ),
    );
    expect(() => openFixedBranch(fixed, root, root)).toThrow(
      "content has changed",
    );
  });
});

describe("Native workflow lifecycle integration", () => {
  it("runs a native background Worker workflow and receives its durable notification", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let childCalls = 0,
      dispatched = false;
    fake.setResponses(
      Array.from({ length: 20 }, () => (context) => {
        if (
          (getCurrentSystemPrompt(context.messages) ?? "").includes(
            "You are a delegated agent.",
          )
        ) {
          childCalls++;
          return fauxAssistantMessage("Workflow evidence inspected.");
        }
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            fauxToolCall("subagent", {
              workflowScript:
                'return await runs.run("inspect", {agent:"delegate",task:"READ_WORKFLOW_EVIDENCE",model:"faux/test"});',
              async: true,
              mission: false,
            }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("Workflow completion acknowledged.");
      }),
    );
    const unbind = bindRuntime("workflow-probe", {
      providers: [fake.provider],
      queryTools: [],
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    let manager: SessionManager | undefined;
    const activity = new AssistantActivity(() => manager);
    const handle = await withRuntimeScope("workflow-probe", () =>
      createResearchSession({
        role: "worker",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        initialPrompt: "START_WORKFLOW_TEST",
        modelRuntime: runtime,
        activity,
      }),
    );
    manager = handle.manager;
    try {
      expect(
        handle.session.getAllTools().some((tool) => tool.name === "subagent"),
      ).toBe(true);
      await handle.session.prompt("START_WORKFLOW_TEST");
      await expect.poll(() => childCalls, { timeout: 20000 }).toBe(1);
      await expect
        .poll(() => activity.ready(handle.session.isIdle), { timeout: 20000 })
        .toBe(true);
      await handle.session.waitForIdle();
      const entries = handle.manager.getBranch();
      const started = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolName === "subagent",
      );
      expect(JSON.stringify(started)).toContain("asyncId");
      expect(
        entries.some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-notify",
        ),
      ).toBe(true);
      expect(
        entries.some(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "evoresearch-helper-receipt",
        ),
      ).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  }, 30000);
});

describe("Researcher refresh summary", () => {
  it("uses Pi context edits for inheritance, refresh and launch snapshots without rewriting history", async () => {
    const root = directory();
    const original = SessionManager.create(root, join(root, "original"));
    const user = original.appendMessage({
      role: "user",
      content: "SUPERSEDED_INPUT",
      timestamp: Date.now(),
    });
    const abandoned = original.appendMessage(
      fauxAssistantMessage(
        fauxToolCall(
          "read",
          { path: "ABANDONED_ATTEMPT" },
          { id: "abandoned" },
        ),
        { stopReason: "length" },
      ),
    );
    original.appendContextEdit(abandoned, null);
    original.appendContextEdit(user, { content: "CORRECTED_INPUT" });
    original.appendMessage(fauxAssistantMessage("Recovered normally"));
    const fixed = reference(original);
    expect(() => assertClosedBranch(original, fixed.leaf_id!)).not.toThrow();
    expect(completeLaunchSnapshot(fixed, root, join(root, "original"))).toEqual(
      fixed,
    );
    const projected = JSON.stringify(
      modelContextEntries(original.getEntries()),
    );
    expect(projected).toContain("CORRECTED_INPUT");
    expect(projected).not.toContain("SUPERSEDED_INPUT");
    expect(projected).not.toContain("ABANDONED_ATTEMPT");
    const conversations: string[] = [];
    const summarize = async (request: SummaryRequest) => {
      conversations.push(request.conversation);
      return "Summary of corrected evidence";
    };
    const child = openFixedBranch(fixed, root, join(root, "worker"));
    await initializeWorkerContext({
      manager: child,
      initialPrompt: "Current assignment",
      summaryTokens: 100,
      summarize,
    });
    const refreshed = SessionManager.create(root, join(root, "refreshed"));
    await initializeRefreshedContext({
      manager: refreshed,
      source: fixed,
      cwd: root,
      sessionDir: join(root, "original"),
      summaryTokens: 100,
      summarize,
    });
    expect(conversations).toHaveLength(2);
    for (const conversation of conversations) {
      expect(conversation).toContain("CORRECTED_INPUT");
      expect(conversation).not.toContain("SUPERSEDED_INPUT");
      expect(conversation).not.toContain("ABANDONED_ATTEMPT");
    }
    const history = readFileSync(fixed.file_path, "utf8");
    expect(history).toContain("SUPERSEDED_INPUT");
    expect(history).toContain("ABANDONED_ATTEMPT");
  });
  it("summarizes all retained history including an earlier summary, and copies no dialogue tail", async () => {
    const root = directory();
    const original = source(root);
    const keep = original
      .getBranch()
      .find(
        (e) =>
          e.type === "message" &&
          e.message.role === "user" &&
          e.message.content === "Recent important discussion",
      )!;
    original.appendCompaction("Previous research summary", keep.id, 400);
    original.appendMessage(
      fauxAssistantMessage(
        fauxToolCall(
          "refresh_researcher",
          { handoff: "Saved handoff text" },
          { id: "refresh" },
        ),
        { stopReason: "toolUse" },
      ),
    );
    original.appendMessage({
      role: "toolResult",
      toolCallId: "refresh",
      toolName: "refresh_researcher",
      content: [
        { type: "text", text: '{"handoff_path":"researcher_handoff.md"}' },
      ],
      isError: false,
      timestamp: Date.now(),
    });
    const fixed = reference(original);
    original.appendMessage(
      fauxAssistantMessage("Future content outside frozen source"),
    );
    const before = readFileSync(original.getSessionFile()!, "utf8");
    const fresh = SessionManager.create(root, join(root, "refreshed"));
    const requests: SummaryRequest[] = [];
    await initializeRefreshedContext({
      manager: fresh,
      source: fixed,
      cwd: root,
      sessionDir: join(root, "refreshed"),
      summaryTokens: 512,
      summarize: async (request) => {
        requests.push(request);
        return "Research conclusions";
      },
      facts: () =>
        "Research handoff: /fixed/researcher_handoff.md — read latest handoff.\nIn-progress Workers: []",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.conversation).toContain("Previous research summary");
    expect(requests[0]!.conversation).toContain(
      "Recent decision retained verbatim",
    );
    expect(requests[0]!.conversation).toContain("refresh_researcher");
    expect(requests[0]!.conversation).not.toContain(
      "Future content outside frozen source",
    );
    const messages = fresh.buildSessionContext().messages;
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages)).toContain("Research conclusions");
    expect(JSON.stringify(messages)).toContain("/fixed/researcher_handoff.md");
    expect(JSON.stringify(messages)).not.toContain(
      "Recent decision retained verbatim",
    );
    expect(JSON.stringify(messages)).not.toContain("Saved handoff text");
    expect(fresh.getEntries().some((e) => e.type === "message")).toBe(false);
    const compaction = fresh
      .getEntries()
      .find((entry) => entry.type === "compaction")!;
    expect(compaction.firstKeptEntryId).toBe(compaction.id);
    expect(readFileSync(original.getSessionFile()!, "utf8")).toBe(before);
  });
});

it("summarizes an explicitly reloaded interrupted conversation without replaying unfinished tools", async () => {
  const root = directory();
  const original = SessionManager.create(root, join(root, "old"));
  original.appendMessage({
    role: "user",
    content: "Prior research",
    timestamp: Date.now(),
  });
  original.appendMessage(
    fauxAssistantMessage(
      fauxToolCall(
        "launch_worker",
        { assignment: "proposal" },
        { id: "unfinished" },
      ),
      { stopReason: "toolUse" },
    ),
  );
  const source = reference(original);
  const fresh = SessionManager.create(root, join(root, "new"));
  const originalBytes = readFileSync(original.getSessionFile()!, "utf8");
  let input = "";
  await initializeRefreshedContext({
    manager: fresh,
    source,
    cwd: root,
    sessionDir: join(root, "new"),
    summaryTokens: 512,
    allowInterruptedSource: true,
    notice:
      "Previous Pi exited without a shutdown record. Worker A is interrupted.",
    facts: "Current SQLite workers: []",
    summarize: async (request) => {
      input = request.conversation;
      return "Previous research decisions";
    },
  });
  expect(input).toContain("launch_worker");
  const messages = fresh.buildSessionContext().messages;
  expect(messages).toHaveLength(1);
  expect(JSON.stringify(messages)).toContain("Worker A is interrupted");
  expect(JSON.stringify(messages)).toContain("Previous research decisions");
  expect(fresh.getEntries().some((e) => e.type === "message")).toBe(false);
  expect(readFileSync(original.getSessionFile()!, "utf8")).toBe(originalBytes);
});

describe("per-role native compaction configuration", () => {
  it.each(["researcher", "worker", "reviewer"] as const)(
    "%s uses its own merged Pi settings for initialization, even with automatic compact disabled",
    async (role) => {
      const root = directory(),
        agentDir = join(root, "agent");
      mkdirSync(agentDir);
      mkdirSync(join(root, ".pi"));
      const globalText = JSON.stringify({
        compaction: {
          enabled: false,
          reserveTokens: 1000,
          keepRecentTokens: 1000,
          modelOverrides: {
            "faux/test": { reserveTokens: 2000 },
            "faux/other": { reserveTokens: 3000 },
          },
        },
      });
      const projectText = JSON.stringify({
        compaction: {
          modelOverrides: { "faux/test": { keepRecentTokens: 64 } },
        },
      });
      writeFileSync(join(agentDir, "settings.json"), globalText);
      writeFileSync(join(root, ".pi/settings.json"), projectText);
      const roleConfig = structuredClone(config);
      const reserveTokens = { researcher: 640, worker: 960, reviewer: 12000 }[
        role
      ];
      roleConfig.roles[role].compaction = {
        reserveTokens: 50, // The inherited/overridden per-model field still wins.
        modelOverrides: { "faux/test": { reserveTokens } },
      };
      roleConfig.roles.worker.inheritance_summary_tokens = 321;
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 32768, maxTokens: 16000 }],
        tokensPerSecond: Infinity,
      });
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      const fixed = reference(source(root));
      const requests: SummaryRequest[] = [];
      const handle = await createResearchSession({
        role,
        cwd: root,
        configRoot: root,
        agentDir,
        config: roleConfig,
        modelRuntime: runtime,
        initialPrompt: "Current assignment",
        ...(role === "worker"
          ? { parentRef: fixed }
          : role === "reviewer"
            ? { researcherSessionSnapshot: fixed }
            : { refreshSource: fixed }),
        summarize: async (request) => {
          requests.push(request);
          return "Inherited findings";
        },
      });
      try {
        const settings = handle.session.settingsManager;
        expect(settings.getCompactionSettings(handle.session.model)).toEqual({
          enabled: false,
          reserveTokens,
          keepRecentTokens: 64,
        });
        expect(
          settings.getCompactionReserveTokens({
            provider: "faux",
            id: "other",
          }),
        ).toBe(3000);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.maxTokens).toBe(
          role === "worker" ? 321 : Math.floor(reserveTokens * 0.8),
        );
        const context =
          role === "reviewer"
            ? handle.initialPrompt
            : JSON.stringify(handle.manager.buildSessionContext().messages);
        expect(context).toContain("Inherited findings");
        if (role === "reviewer")
          expect(context).toContain("Recent decision retained verbatim");
        else expect(context).not.toContain("Recent decision retained verbatim");
        settings.setHideThinkingBlock(true);
        await settings.flush();
        await settings.reload();
        expect(settings.getCompactionSettings(handle.session.model)).toEqual({
          enabled: false,
          reserveTokens,
          keepRecentTokens: 64,
        });
        expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(
          globalText,
        );
        expect(readFileSync(join(root, ".pi/settings.json"), "utf8")).toBe(
          projectText,
        );
      } finally {
        await handle.dispose();
      }
    },
  );
});

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s records initialization summary usage in native metadata and survives reopening",
  async (role) => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
      tokensPerSecond: Infinity,
    });
    const summary = {
      ...fauxAssistantMessage("Inherited summary"),
      usage: {
        input: 100,
        output: 20,
        cacheRead: 50,
        cacheWrite: 10,
        totalTokens: 180,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    fake.setResponses([
      summary,
      fauxAssistantMessage("Ready ".repeat(300)),
      fauxAssistantMessage("Second reply"),
      summary,
    ]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const summaryCall = vi.spyOn(runtime, "completeSimple");
    const roleConfig = structuredClone(config);
    roleConfig.roles.reviewer.compaction = {
      reserveTokens: 640,
      keepRecentTokens: 64,
    };
    const fixed = reference(source(root));
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config: roleConfig,
      modelRuntime: runtime,
      initialPrompt: "Current assignment",
      ...(role === "worker"
        ? { parentRef: fixed }
        : role === "reviewer"
          ? { researcherSessionSnapshot: fixed }
          : { refreshSource: fixed }),
    });
    const path = handle.manager.getSessionFile()!;
    try {
      const records = () =>
        handle.manager.getEntries().filter((entry) => entry.type === "usage");
      expect(records()).toHaveLength(1);
      expect(records()[0]).toMatchObject({
        kind: "research_summary",
        usage: (await summaryCall.mock.results[0]!.value).usage,
      });
      expect(
        JSON.stringify(handle.manager.buildSessionContext().messages),
      ).not.toContain("research_summary");
      await handle.session.prompt("Continue " + "evidence ".repeat(200));
      if (role === "researcher") {
        await handle.session.prompt("Another turn before compact");
        await handle.session.compact();
        expect(records()).toHaveLength(2);
        // The same cost is not also attached to the compaction record.
        expect(
          handle.manager
            .getEntries()
            .filter((entry) => entry.type === "compaction")
            .every((entry) => !entry.usage),
        ).toBe(true);
      }
    } finally {
      await handle.dispose();
    }
    const restored = SessionManager.open(path);
    expect(
      restored.getEntries().filter((entry) => entry.type === "usage"),
    ).toHaveLength(role === "researcher" ? 2 : 1);
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[0].type).toBe("session");
    expect(lines.filter((entry) => entry.type === "session")).toHaveLength(1);
  },
);

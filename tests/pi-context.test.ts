import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { researchSpecFixture } from "../src/dev/fixture-spec.js";
import { researcherMemory } from "../src/roles/prompts.js";
import { afterEach, describe, expect, it } from "vitest";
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
  initializeInheritedContext,
  initializeRefreshedContext,
  type SummaryRequest,
  reference,
} from "../src/pi/context.js";
import {
  createResearchSession,
  subagentExtensionPaths,
} from "../src/pi/session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../src/delegation/runtime-bridge.js";
import { probeChildBridgeDiscovery } from "../src/delegation/capabilities.js";
import { roleInstructions } from "../src/roles/prompts.js";
import { fileURLToPath } from "node:url";
import type {
  FrameworkConfig,
  TaskSpec,
  SessionRef,
} from "../src/protocol/index.js";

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
  llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
  roles: {
    researcher: { model: "faux/test", thinking: "off" },
    worker: { model: "faux/test", thinking: "off" },
    reviewer: { model: "faux/test", thinking: "off" },
  },
  context: {
    researcher: {
      compact_at: 0.7,
      summary_tokens: 512,
      keep_recent_tokens: 64,
    },
    worker_inheritance: { summary_tokens: 512 },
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
    await initializeInheritedContext({
      manager: child,
      role: "worker",
      initialPrompt: "Implement new assignment",
      summarize: async () => "Parent code findings",
      summaryTokens: 512,
      keepRecentTokens: 64,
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
  it("Reviewer retains recent Researcher dialogue and separates current review instructions", async () => {
    const root = directory(),
      parent = source(root),
      out = join(root, "reviewer");
    mkdirSync(out);
    const child = openFixedBranch(reference(parent), root, out);
    await initializeInheritedContext({
      manager: child,
      role: "reviewer",
      initialPrompt: "Check candidate deadbeef against assignment",
      summarize: async () => "Earlier research summary",
      summaryTokens: 512,
      keepRecentTokens: 64,
    });
    const prompt = JSON.stringify(child.buildSessionContext().messages);
    expect(prompt).toContain("Recent decision retained verbatim");
    expect(prompt).toContain("Check candidate deadbeef");
    expect(prompt).toContain("Earlier research summary");
    expect(readFileSync(child.getSessionFile()!, "utf8")).toContain(
      "Initial research discussion",
    );
  });
  it("loads the actual pinned SDK and subagents package and runs a request through the provider decorator", async () => {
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
      task: {} as TaskSpec,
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
      expect(subagentExtensionPaths()[0]).toContain("pi-subagents");
      expect(handle.session.getAllTools().some((t) => t.name === "Agent")).toBe(
        true,
      );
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
        task: {} as TaskSpec,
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

  it("a fresh child runtime gets gated providers and query tools through public extension discovery", async () => {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const extension = fileURLToPath(
      new URL("../src/delegation/runtime-bridge.ts", import.meta.url),
    );
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test" }],
      tokensPerSecond: Infinity,
    });
    fake.setResponses([fauxAssistantMessage("Independent child response")]);
    const unbind = bindRuntime("probe", {
      providers: [fake.provider],
      queryTools: [
        {
          name: "list_completed_workers",
          label: "Experiments",
          description: "Read-only research index",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text" as const, text: "[]" }],
            details: {},
          }),
        },
      ],
    });
    try {
      expect(
        (await probeChildBridgeDiscovery(root, extension, agentDir)).available,
      ).toBe(false);
      mkdirSync(join(root, ".pi"));
      writeFileSync(
        join(root, ".pi", "settings.json"),
        JSON.stringify({ extensions: [extension] }),
      );
      expect(
        (await probeChildBridgeDiscovery(root, extension, agentDir)).available,
      ).toBe(true);
      const childRuntime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      expect(childRuntime.getProvider("faux")).toBeUndefined();
      const loader = new DefaultResourceLoader({ cwd: root, agentDir });
      await withRuntimeScope("probe", () => loader.reload());
      const { session } = await createAgentSession({
        cwd: root,
        agentDir,
        modelRuntime: childRuntime,
        model: fake.getModel(),
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(root),
      });
      await session.bindExtensions({});
      try {
        expect(
          session
            .getAllTools()
            .some((t) => t.name === "list_completed_workers"),
        ).toBe(true);
        await session.prompt("Read the task.");
        expect(fake.state.callCount).toBe(1);
      } finally {
        await session.abort();
        await session.extensionRunner?.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        session.dispose();
      }
    } finally {
      unbind();
    }
  });

  it("the real pi-subagents Agent tool starts Explore with the bridge query tool", async () => {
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
      models: [{ id: "test", contextWindow: 200000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let childSawQuery = false;
    let childSawBash = false;
    let childSawInstructions = false;
    let ownerSessionId: string | undefined;
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("Agent", {
          prompt: "Explore earlier experiments",
          description: "Explore prior experiments",
          subagent_type: "Explore",
          model: "faux/test",
          run_in_background: false,
        }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        childSawQuery = !!context.tools?.some(
          (t) => t.name === "list_completed_workers",
        );
        childSawBash = !!context.tools?.some((t) => t.name === "bash");
        childSawInstructions = (context.systemPrompt ?? "").includes(
          roleInstructions("subagent"),
        );
        return fauxAssistantMessage("Explored prior experiments.");
      },
      (context) => {
        expect(context.systemPrompt).not.toContain(
          roleInstructions("subagent"),
        );
        return fauxAssistantMessage("Research complete.");
      },
    ]);
    const unbind = bindRuntime("subagent-probe", {
      providers: [fake.provider],
      helperInstructions: (context) =>
        context.sessionManager.getSessionId() === ownerSessionId
          ? undefined
          : roleInstructions("subagent"),
      queryTools: [
        {
          name: "list_completed_workers",
          label: "Experiments",
          description: "Read-only research index",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text" as const, text: "[]" }],
            details: {},
          }),
        },
      ],
    });
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const handle = await withRuntimeScope("subagent-probe", () =>
      createResearchSession({
        role: "researcher",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        task: {} as TaskSpec,
        initialPrompt: "Investigate",
        modelRuntime: runtime,
      }),
    );
    try {
      ownerSessionId = handle.manager.getSessionId();
      await handle.session.prompt("Explore the past experiments.");
      expect(fake.state.callCount).toBe(3);
      expect(childSawQuery).toBe(true);
      expect(childSawBash).toBe(true);
      expect(childSawInstructions).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  });

  it("Reviewer skips an empty summary interval and inherited compact boundaries stay valid", async () => {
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
    mkdirSync(out);
    const child = openFixedBranch(reference(parent), root, out);
    let calls = 0;
    await initializeInheritedContext({
      manager: child,
      role: "reviewer",
      initialPrompt: "Review this candidate",
      summarize: async (request) => {
        calls++;
        expect(request.conversation).toContain("PREVIOUS COMPACTED KNOWLEDGE");
        return "Merged inherited summary";
      },
      summaryTokens: 512,
      keepRecentTokens: 1000,
    });
    expect(calls).toBe(1);
    const context = JSON.stringify(child.buildSessionContext().messages);
    expect(context).toContain("Recent important discussion");
    expect(context).not.toContain("Initial research discussion");
    expect(context).toContain("Merged inherited summary");
    const short = SessionManager.inMemory(root);
    short.appendMessage({
      role: "user",
      content: "Only recent task",
      timestamp: Date.now(),
    });
    await initializeInheritedContext({
      manager: short,
      role: "reviewer",
      initialPrompt: "Check implementation",
      summarize: async () => {
        throw new Error("Should not request a summary for an empty interval");
      },
      summaryTokens: 512,
      keepRecentTokens: 1000,
    });
    expect(JSON.stringify(short.buildSessionContext().messages)).toContain(
      "Only recent task",
    );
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
      task: {} as TaskSpec,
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
    await initializeInheritedContext({
      manager: child,
      role: "worker",
      initialPrompt: "Implement child assignment",
      summarize: async (request) => {
        input = request.conversation;
        return "Combined inheritance memory";
      },
      summaryTokens: 512,
      keepRecentTokens: 64,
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
      task: {} as TaskSpec,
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
      // Give native Pi a recent turn to retain while summarizing the earlier context.
      await handle.session.prompt(
        "Continue the current research using the saved evidence. ".repeat(10),
      );
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toContain(initialPrompt);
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
    } finally {
      await handle.dispose();
    }
  });
});

describe("Research memory failure diagnostics", () => {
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
      task: {} as TaskSpec,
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

describe("Public Workflow lifecycle integration", () => {
  it("runs a real Worker SubagentWorkflow and records a durable completion notification", async () => {
    const { workflowState } = await import("../src/delegation/activity.js");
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
      models: [{ id: "test", contextWindow: 64000, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let childCalls = 0,
      dispatched = false;
    fake.setResponses(
      Array.from({ length: 12 }, () => (context) => {
        const serialized = JSON.stringify(context.messages);
        if (
          serialized.includes("READ_WORKFLOW_EVIDENCE") &&
          !serialized.includes("START_WORKFLOW_TEST")
        ) {
          childCalls++;
          return fauxAssistantMessage("Workflow evidence inspected.");
        }
        if (!dispatched) {
          dispatched = true;
          return fauxAssistantMessage(
            fauxToolCall("SubagentWorkflow", {
              script:
                'export const meta = { name: "inspect", description: "Inspect evidence" }; return await agent("READ_WORKFLOW_EVIDENCE", { agentType: "general-purpose", model: "faux/test" });',
            }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage(
          "Waiting for or acknowledging the workflow completion.",
        );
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
    const handle = await withRuntimeScope("workflow-probe", () =>
      createResearchSession({
        role: "worker",
        cwd: root,
        configRoot: root,
        agentDir,
        config,
        task: {} as TaskSpec,
        initialPrompt: "START_WORKFLOW_TEST",
        modelRuntime: runtime,
      }),
    );
    try {
      expect(
        handle.session.getAllTools().some((t) => t.name === "SubagentWorkflow"),
      ).toBe(true);
      await handle.session.prompt("START_WORKFLOW_TEST");
      const deadline = Date.now() + 10000;
      while (
        Date.now() < deadline &&
        !workflowState(handle.manager.getBranch()).finished.size
      )
        await new Promise((resolve) => setTimeout(resolve, 50));
      await handle.session.waitForIdle();
      const state = workflowState(handle.manager.getBranch());
      expect(childCalls).toBe(1);
      expect(state.finished.size).toBe(1);
      expect(state.pending.size).toBe(0);
      const entries = handle.manager.getBranch();
      const started = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolName === "SubagentWorkflow",
      );
      expect(JSON.stringify(started)).toContain("taskId");
      const notificationIndex = entries.findIndex(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "subagent-notification",
      );
      if (notificationIndex > entries.indexOf(started!))
        expect(
          workflowState(entries.slice(0, notificationIndex)).pending.size,
        ).toBe(1);
      const inherited = [
        ...entries.slice(0, notificationIndex),
        {
          type: "custom_message",
          customType: "evoresearch-task",
          id: "new-task",
          parentId: null,
          timestamp: new Date().toISOString(),
          content: "Child task",
          display: false,
        } as (typeof entries)[number],
      ];
      expect(workflowState(inherited).pending.size).toBe(0);
      expect(
        entries.some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-notification",
        ),
      ).toBe(true);
    } finally {
      await handle.dispose();
      unbind();
    }
  }, 15000);
});

describe("Researcher refresh summary", () => {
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
    expect(readFileSync(original.getSessionFile()!, "utf8")).toBe(before);
  });
});

import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { researchSpecFixture } from "../../src/dev/fixture-spec.js";
import { researcherContinuationMessage } from "../../src/roles/prompts.js";
import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { reference } from "../../src/pi/context.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("Researcher compact keeps framework context separate from its summary; Reviewer uses Pi default", async () => {
  for (const role of ["researcher", "reviewer"] as const) {
    const root = directory(),
      agentDir = join(root, "agent");
    mkdirSync(agentDir);
    const handoff = join(root, "researcher_handoff.md");
    writeFileSync(handoff, "Previous handoff body");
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
    const runtime = await createContextRuntime(agentDir, fake.provider);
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
      continuationPrompt: () =>
        researcherContinuationMessage({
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
        } as unknown as import("../../src/protocol/index.js").Snapshot) +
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
        expect(latest.summary).toBe("Custom research memory");
        const current = handle.manager
          .getEntries()
          .findLast((e) => e.type === "message" && e.message.role === "user");
        expect(JSON.stringify(current)).toContain("loss=0.123456789");
        expect(JSON.stringify(current)).toContain("Research instructions:");
        expect(JSON.stringify(current)).toContain(
          JSON.stringify(handoff).slice(1, -1),
        );
        expect(JSON.stringify(current)).not.toContain("Previous handoff body");
        expect(latest.summary).not.toContain("# Frozen instructions");
        expect(latest.summary).not.toContain("Research instructions:");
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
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
    await expect(handle.compactWhenIdle()).rejects.toThrow(
      "Summary API failed",
    );
    expect(fake.state.callCount).toBe(0);
    expect(
      handle.manager.getEntries().filter((e) => e.type === "compaction"),
    ).toHaveLength(0);
  } finally {
    await handle.dispose();
  }
});

it("rejects a truncated Researcher summary without recording a compaction", async () => {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 8192, maxTokens: 8192 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses(
    Array.from({ length: 4 }, () =>
      fauxAssistantMessage("An incomplete summary", { stopReason: "length" }),
    ),
  );
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt: "",
    sessionRef: reference(source(root)),
    modelRuntime: runtime,
  });
  const original = structuredClone(
    handle.manager.buildSessionContext().messages,
  );
  try {
    await expect(handle.compactWhenIdle()).rejects.toThrow();
    expect(fake.state.callCount).toBe(4);
    expect(handle.manager.buildSessionContext().messages).toEqual(original);
    expect(
      handle.manager
        .getEntries()
        .filter((entry) => entry.type === "compaction"),
    ).toHaveLength(0);
    expect(JSON.stringify(handle.manager.getEntries())).toContain(
      "generation hit the token cap and the summary is incomplete",
    );
  } finally {
    await handle.dispose();
  }
});

it("lets native automatic compact handle oversized recorded context", async () => {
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const initialPrompt = "Earlier research evidence. ".repeat(4000);
  const recorded = SessionManager.create(root, join(root, "sessions"));
  recorded.appendMessage({
    role: "user",
    content: initialPrompt,
    timestamp: Date.now(),
  });
  recorded.appendMessage(fauxAssistantMessage("Recorded earlier conclusions"));
  const summaries: string[] = [];
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt,
    sessionRef: reference(recorded),
    modelRuntime: runtime,
    continuationPrompt: () => "Frozen task and current experiment facts",
    summarize: async (request) => {
      summaries.push(JSON.stringify(request.messages));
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
    expect(summaries).toHaveLength(1);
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

it("replaces the previous summary while retaining the native dialogue boundary", async () => {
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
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
      summaries.push(
        request.previousSummary ?? "",
        JSON.stringify(request.messages),
      );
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

it("keeps a large context message outside the summary without an extra input limit", async () => {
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt: "",
    sessionRef: reference(original),
    modelRuntime: runtime,
    continuationPrompt: () => "Exact evidence ".repeat(10000),
    summarize: async () => "Short discussion summary",
  });
  try {
    await handle.compactWhenIdle();
    expect(fake.state.callCount).toBe(0);
    const summary = handle.manager
      .getEntries()
      .findLast((entry) => entry.type === "compaction");
    expect(summary?.type).toBe("compaction");
    if (summary?.type !== "compaction") throw new Error("Missing compaction");
    expect(summary.summary).toBe("Short discussion summary");
    expect(
      JSON.stringify(handle.manager.buildSessionContext().messages),
    ).toContain("Exact evidence ".repeat(10000));
    expect(
      JSON.stringify(handle.manager.buildSessionContext().messages),
    ).toContain("Recent decision retained verbatim");
  } finally {
    await handle.dispose();
  }
});

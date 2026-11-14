import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { prepareReviewerBackground, reference } from "../../src/pi/context.js";
import { createResearchSession } from "../support/research-session.js";
import { roleInstructions } from "../../src/roles/prompts.js";
import {
  contextConfig as config,
  createContextRuntime,
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("Reviewer initializes shared background before the runner submits its review task", async () => {
  const root = directory(),
    parent = source(root),
    out = join(root, "reviewer");
  mkdirSync(out);
  const child = SessionManager.create(root, out);
  const background = await prepareReviewerBackground({
    source: reference(parent),
    cwd: root,
    summarize: async () => "Earlier research summary",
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
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const summarize = vi.fn(async () => "RESEARCHER_BACKGROUND_SUMMARY");
  const roleConfig = structuredClone(config);
  roleConfig.roles.reviewer.compaction = {
    enabled: false,
    keepRecentTokens: 64,
  };
  const saved: ReturnType<typeof reference>[] = [];
  let cached: import("../../src/pi/context.js").ReviewerBackground | undefined;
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
  "lets Pi handle the receiving capacity without truncating Reviewer input (oversized task: %s)",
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
    const runtime = await createContextRuntime(agentDir, fake.provider);
    const task = oversizedTask
      ? "assignment ".repeat(20000)
      : "<review_task>Commit A: Preserve this complete assignment.</review_task>";
    const summarize = vi.fn(async () => "Condensed research constraints");
    const cache = vi.fn();
    const roleConfig = structuredClone(config);
    roleConfig.roles.reviewer.compaction = { reserveTokens: 640 };
    const handle = await createResearchSession({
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
    try {
      expect(handle.initialPrompt).toContain(task);
      expect(handle.initialPrompt).toContain(
        "quoted researcher reasoning ".repeat(20000),
      );
      expect(summarize).not.toHaveBeenCalled();
      expect(cache).not.toHaveBeenCalled();
    } finally {
      await handle.dispose();
    }
  },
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
  SessionManager.create(root, out);
  let calls = 0;
  const background = await prepareReviewerBackground({
    source: reference(parent),
    cwd: root,
    summarize: async (request) => {
      calls++;
      expect(JSON.stringify(request.messages)).toContain(
        "PREVIOUS COMPACTED KNOWLEDGE",
      );
      expect(JSON.stringify(request.messages)).toContain(
        "Recent important discussion",
      );
      expect(JSON.stringify(request.messages)).toContain(
        "Recent decision retained verbatim",
      );
      expect(JSON.stringify(request.messages)).not.toContain(
        "Initial research discussion",
      );
      return "Merged inherited summary";
    },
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
    summarize: async (request) => {
      expect(JSON.stringify(request.messages)).toContain("Only recent task");
      expect(JSON.stringify(request.messages)).toContain("Recent reply");
      return "Summary of the entire short discussion";
    },
    keepRecentTokens: 1000,
  });
  expect(recent.recentConversation).toContain("Only recent task");
  expect(recent.summary).toBe("Summary of the entire short discussion");
});

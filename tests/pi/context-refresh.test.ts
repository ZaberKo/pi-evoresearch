import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  assertClosedBranch,
  completeLaunchSnapshot,
  initializeRefreshedContext,
  initializeWorkerContext,
  openFixedBranch,
  reference,
  type SummaryRequest,
} from "../../src/pi/context.js";
import { modelContextEntries } from "../../src/pi/context-entries.js";
import {
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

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
      fauxToolCall("read", { path: "ABANDONED_ATTEMPT" }, { id: "abandoned" }),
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
  const projected = JSON.stringify(modelContextEntries(original.getEntries()));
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

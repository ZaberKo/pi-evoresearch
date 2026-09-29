import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  initializeInheritedContext,
  openFixedBranch,
  reference,
  type ReviewerInheritanceCache,
} from "../src/pi/context.js";
import { sessionUsage, usageScopeType } from "../src/pi/usage.js";
import type { SessionRef } from "../src/protocol/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "evo-review-cache-"));
  roots.push(cwd);
  const sessionDir = join(cwd, "sessions");
  const parent = SessionManager.create(cwd, sessionDir);
  parent.appendMessage({
    role: "user",
    content: "EARLIER_GOALS " + "research ".repeat(200),
    timestamp: Date.now(),
  });
  parent.appendMessage(fauxAssistantMessage("EARLIER_REASONING"));
  parent.appendMessage({
    role: "user",
    content: "RECENT_REQUEST",
    timestamp: Date.now(),
  });
  parent.appendMessage(
    fauxAssistantMessage(
      fauxToolCall("launch_worker", { description: "LAUNCH_INTENT" }),
      { stopReason: "toolUse" },
    ),
  );
  const call = parent.getBranch().at(-1)!;
  if (
    call.type !== "message" ||
    call.message.role !== "assistant" ||
    call.message.content[0]?.type !== "toolCall"
  )
    throw new Error("Missing launch");
  parent.appendMessage({
    role: "toolResult",
    toolCallId: call.message.content[0].id,
    toolName: "launch_worker",
    content: [{ type: "text", text: "WORKER_ACCEPTED" }],
    isError: false,
    timestamp: Date.now(),
  });
  const source = reference(parent);
  const cache: ReviewerInheritanceCache = {
    source,
    sessions: [],
    cwd,
    sessionDir,
  };
  const summarize = vi.fn(async () => "SHARED_BACKGROUND");
  const initialize = async (
    sessions: SessionRef[] = [],
    overrides: Partial<Parameters<typeof initializeInheritedContext>[0]> = {},
  ) => {
    const manager = openFixedBranch(source, cwd, sessionDir);
    manager.appendCustomEntry(usageScopeType, {
      session_id: manager.getSessionId(),
    });
    await initializeInheritedContext({
      manager,
      role: "reviewer",
      initialPrompt: "REVIEW_CURRENT_COMMIT",
      summarize,
      summaryTokens: 512,
      keepRecentTokens: 1,
      reviewerCache: { ...cache, sessions },
      ...overrides,
    });
    manager.appendMessage({
      role: "user",
      content: overrides.initialPrompt ?? "REVIEW_CURRENT_COMMIT",
      timestamp: Date.now(),
    });
    return manager;
  };
  return { parent, source, cache, summarize, initialize };
}

it("reuses only the saved initialization summary and fixed launch tail across independent Reviewers", async () => {
  const f = fixture();
  const first = await f.initialize([], {
    initialPrompt: "FIRST_REVIEW_COMMIT_A",
  });
  const compact = first.getBranch().find((e) => e.type === "compaction")!;
  expect(JSON.stringify(first.getBranch(compact.id))).not.toContain(
    "FIRST_REVIEW_COMMIT_A",
  );
  first.appendMessage(fauxAssistantMessage("FIRST_REVIEW_PRIVATE_FINDINGS"));
  first.appendCompaction("FIRST_REVIEW_PRIVATE_SUMMARY", null, 500);
  const saved = reference(first);
  first.appendMessage(fauxAssistantMessage("UNRECORDED_LATER_REVIEW"));
  f.parent.appendMessage(fauxAssistantMessage("LATER_RESEARCH_DISCUSSION"));
  const second = await f.initialize([saved], {
    initialPrompt: "SECOND_REVIEW_COMMIT_B",
  });
  expect(f.summarize).toHaveBeenCalledTimes(1);
  const context = JSON.stringify(second.buildSessionContext().messages);
  for (const text of [
    "SHARED_BACKGROUND",
    "LAUNCH_INTENT",
    "WORKER_ACCEPTED",
    "SECOND_REVIEW_COMMIT_B",
  ])
    expect(context).toContain(text);
  const disk = readFileSync(second.getSessionFile()!, "utf8");
  for (const text of [
    "FIRST_REVIEW_COMMIT_A",
    "FIRST_REVIEW_PRIVATE_FINDINGS",
    "FIRST_REVIEW_PRIVATE_SUMMARY",
    "UNRECORDED_LATER_REVIEW",
    "LATER_RESEARCH_DISCUSSION",
  ])
    expect(disk).not.toContain(text);
  expect(second.getSessionId()).not.toBe(first.getSessionId());
});

it("reuses the original retained boundary together with its summary", async () => {
  const f = fixture();
  const first = await f.initialize();
  const second = await f.initialize([reference(first)], {
    keepRecentTokens: 100000,
  });
  expect(f.summarize).toHaveBeenCalledTimes(1);
  const firstCompact = first.getBranch().find((e) => e.type === "compaction")!;
  const secondCompact = second
    .getBranch()
    .find((e) => e.type === "compaction")!;
  expect(secondCompact).toMatchObject({
    summary: "SHARED_BACKGROUND",
    firstKeptEntryId: (firstCompact as { firstKeptEntryId: string })
      .firstKeptEntryId,
  });
  expect(JSON.stringify(second.buildSessionContext().messages)).not.toContain(
    "EARLIER_GOALS",
  );
  expect(
    first.getBranch().find((e) => e.type === "compaction")?.details,
  ).toBeUndefined();
});

it("does not use a later review compaction when initialization was never saved", async () => {
  const f = fixture();
  const other = openFixedBranch(f.source, f.cache.cwd, f.cache.sessionDir);
  other.appendMessage({
    role: "user",
    content: "REVIEW_TASK",
    timestamp: Date.now(),
  });
  other.appendCompaction("PRIVATE_REVIEW_SUMMARY", null, 50);
  const second = await f.initialize([reference(other)]);
  expect(f.summarize).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(second.buildSessionContext().messages)).not.toContain(
    "PRIVATE_REVIEW_SUMMARY",
  );
});

it.each(["missing", "modified", "invalid JSON"])(
  "regenerates if the saved cache is %s",
  async (damage) => {
    const f = fixture();
    const first = await f.initialize();
    const saved = reference(first);
    if (damage === "missing") rmSync(saved.file_path);
    else if (damage === "modified")
      writeFileSync(
        saved.file_path,
        readFileSync(saved.file_path, "utf8").replace(
          "SHARED_BACKGROUND",
          "TAMPERED_BACKGROUND",
        ),
      );
    else writeFileSync(saved.file_path, "broken\n");
    const second = await f.initialize([saved]);
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(second.buildSessionContext().messages)).toContain(
      "SHARED_BACKGROUND",
    );
  },
);

it("does not hide a corrupted launch source behind a valid cache", async () => {
  const f = fixture();
  const first = await f.initialize();
  writeFileSync(
    f.source.file_path,
    readFileSync(f.source.file_path, "utf8").replace(
      "EARLIER_GOALS",
      "TAMPERED_GOALS",
    ),
  );
  await expect(f.initialize([reference(first)])).rejects.toThrow(
    "branch content has changed",
  );
  expect(f.summarize).toHaveBeenCalledTimes(1);
});

it("does not copy or bill summary usage again on a cache hit", async () => {
  const f = fixture();
  const first = openFixedBranch(f.source, f.cache.cwd, f.cache.sessionDir);
  first.appendCustomEntry(usageScopeType, { session_id: first.getSessionId() });
  await f.initialize([], {
    manager: first,
    summarize: async () => {
      first.appendUsage("research_summary", "faux", "test", {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      return "SHARED_BACKGROUND";
    },
  });
  const second = await f.initialize([reference(first)]);
  expect(f.summarize).not.toHaveBeenCalled();
  expect(
    sessionUsage(first.getSessionId(), first.getEntries()).usage.total_tokens,
  ).toBe(120);
  expect(
    sessionUsage(second.getSessionId(), second.getEntries()).usage,
  ).toMatchObject({ total_tokens: 0, incomplete: false });
});

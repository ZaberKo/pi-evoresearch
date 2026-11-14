import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  prepareReviewerBackground,
  reference,
  type SummaryRequest,
} from "../../src/pi/context.js";
import { reviewerInitialMessage } from "../../src/roles/prompts.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(result = "WORKER_ACCEPTED") {
  const cwd = mkdtempSync(join(tmpdir(), "evo-review-cache-"));
  roots.push(cwd);
  const sessionDir = join(cwd, "sessions");
  const parent = SessionManager.create(cwd, sessionDir);
  parent.appendMessage({
    role: "system",
    content: "RESEARCHER_ONLY_SYSTEM",
    timestamp: Date.now(),
    sections: { addendum: "RESEARCHER_ROLE" },
    toolsAdded: [
      {
        name: "launch_worker",
        description: "Launch",
        parameters: { type: "object", properties: {} },
      },
    ],
  });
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
    content: [{ type: "text", text: result }],
    isError: false,
    timestamp: Date.now(),
  });
  const source = reference(parent);
  const options = {
    source,
    cwd,
    summarize: vi.fn(async (_request: SummaryRequest) => "SHARED_BACKGROUND"),
    keepRecentTokens: 1,
  };
  return { parent, source, options };
}

it("prepares reference text without copying native history or writing cache metadata", async () => {
  const f = fixture();
  const before = readFileSync(f.source.file_path, "utf8");
  const background = await prepareReviewerBackground(f.options);
  expect(background.summary).toBe("SHARED_BACKGROUND");
  expect(background.recentConversation).toContain("LAUNCH_INTENT");
  expect(background.recentConversation).toContain("WORKER_ACCEPTED");
  const input = reviewerInitialMessage(background, "CURRENT_REVIEW_TASK");
  expect(input).not.toContain("RESEARCHER_ONLY_SYSTEM");
  expect(input).not.toContain("RESEARCHER_ROLE");
  expect(readFileSync(f.source.file_path, "utf8")).toBe(before);
  expect(f.options.summarize).toHaveBeenCalledTimes(1);
  const summaryInput = JSON.stringify(
    f.options.summarize.mock.calls[0]![0].messages,
  );
  for (const marker of [
    "EARLIER_GOALS",
    "EARLIER_REASONING",
    "RECENT_REQUEST",
    "LAUNCH_INTENT",
    "WORKER_ACCEPTED",
  ])
    expect(summaryInput).toContain(marker);
});

it("does not request a summary when the source has no conversation to summarize", async () => {
  const f = fixture();
  const empty = SessionManager.create(
    f.options.cwd,
    join(f.options.cwd, "empty"),
  );
  empty.appendMessage({
    role: "system",
    content: "RESEARCHER_SYSTEM_ONLY",
    timestamp: 0,
  });
  empty.appendMessage({ role: "user", content: "", timestamp: 0 });
  const background = await prepareReviewerBackground({
    ...f.options,
    source: reference(empty),
  });
  expect(background.summary).toBe(
    "No Researcher discussion is available to summarize.",
  );
  expect(f.options.summarize).not.toHaveBeenCalled();
});

it("regenerates from the fixed launch boundary when there is no in-memory background", async () => {
  const f = fixture();
  const first = await prepareReviewerBackground(f.options);
  f.parent.appendMessage(fauxAssistantMessage("LATER_RESEARCH_DISCUSSION"));
  const second = await prepareReviewerBackground(f.options);
  expect(second).toEqual(first);
  expect(JSON.stringify(second)).not.toContain("LATER_RESEARCH_DISCUSSION");
  expect(f.options.summarize).toHaveBeenCalledTimes(2);
  for (const [request] of f.options.summarize.mock.calls)
    expect(JSON.stringify(request.messages)).not.toContain(
      "LATER_RESEARCH_DISCUSSION",
    );
});

it("rejects a changed source when generating background", async () => {
  const f = fixture();
  writeFileSync(
    f.source.file_path,
    readFileSync(f.source.file_path, "utf8").replace(
      "EARLIER_GOALS",
      "TAMPERED_GOALS",
    ),
  );
  await expect(prepareReviewerBackground(f.options)).rejects.toThrow(
    "branch content has changed",
  );
  expect(f.options.summarize).not.toHaveBeenCalled();
});

it("preserves a long recent tool result verbatim beyond Pi's summary truncation limit", async () => {
  const result =
    "BEGIN " +
    "完整的近期工具结果 <section>\n".repeat(800) +
    "IMPORTANT_FINAL_EVIDENCE";
  const f = fixture(result);
  const background = await prepareReviewerBackground(f.options);
  expect(background.recentConversation).toContain(result);
  expect(background.recentConversation).toContain("LAUNCH_INTENT");
  expect(background.recentConversation).not.toContain("characters truncated");
  expect(background.recentConversation).not.toContain("EARLIER_GOALS");
  expect(f.options.summarize.mock.calls.length).toBe(1);
});

it("uses keepRecentTokens to retain more recent messages instead of shortening individual results", async () => {
  const result = "RESULT " + "evidence ".repeat(600) + "END";
  const f = fixture(result);
  const small = await prepareReviewerBackground(f.options);
  const large = await prepareReviewerBackground({
    ...f.options,
    keepRecentTokens: 20000,
  });
  expect(small.recentConversation).not.toContain("EARLIER_GOALS");
  expect(large.recentConversation).toContain("EARLIER_GOALS");
  expect(large.recentConversation).toContain("RECENT_REQUEST");
  expect(small.recentConversation).toContain(result);
  expect(large.recentConversation).toContain(result);
  expect(f.options.summarize).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.options.summarize.mock.calls[1]![0].messages)).toBe(
    JSON.stringify(f.options.summarize.mock.calls[0]![0].messages),
  );
});

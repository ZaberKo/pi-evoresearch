import { expect, it, vi } from "vitest";
import {
  assertReviewerInputFits,
  summarizeWithinWindow,
  summaryInput,
  textTokens,
} from "../../src/pi/context-budget.js";
import type { SummaryRequest } from "../../src/pi/context.js";
import { reviewerInitialMessage } from "../../src/roles/prompts.js";

const request: SummaryRequest = {
  role: "reviewer",
  instructions: "Summarize research evidence.",
  conversation: "Research evidence",
  maxTokens: 128,
};

it("summarizes all oversized source pieces within the receiving model's input budget", async () => {
  const calls: string[] = [];
  const source = Array.from({ length: 6000 }, (_, n) => `evidence-${n} `).join(
    "",
  );
  const summarize = vi.fn(async (part: SummaryRequest) => {
    const input = summaryInput(part);
    expect(
      textTokens(input) + textTokens(part.instructions) + part.maxTokens,
    ).toBeLessThanOrEqual(2048);
    calls.push(input);
    return "Condensed evidence";
  });
  const result = await summarizeWithinWindow(
    { ...request, conversation: source, previousSummary: "PREVIOUS_FACTS" },
    summarize,
    2048,
  );
  expect(result).toBe("Condensed evidence");
  expect(calls.filter((input) => input.includes("evidence-")).join("")).toBe(
    "Previous summary:\nPREVIOUS_FACTS\n\n" + source,
  );
  expect(summarize.mock.calls.length).toBeGreaterThan(1);
});

it("does not retry an expanding summary indefinitely", async () => {
  await expect(
    summarizeWithinWindow(
      { ...request, conversation: "data ".repeat(4000) },
      async (part) => part.conversation,
      2048,
    ),
  ).rejects.toThrow("did not reduce");
});

it("cancels between summary calls and rejects an impossible instruction budget", async () => {
  const abort = new AbortController();
  const summarize = vi.fn(async () => {
    abort.abort(new Error("Stopped"));
    return "summary";
  });
  await expect(
    summarizeWithinWindow(
      {
        ...request,
        conversation: "evidence ".repeat(4000),
        signal: abort.signal,
      },
      summarize,
      2048,
    ),
  ).rejects.toThrow("Stopped");
  expect(summarize).toHaveBeenCalledTimes(1);
  await expect(
    summarizeWithinWindow(
      { ...request, instructions: "x".repeat(12000) },
      summarize,
      2048,
    ),
  ).rejects.toThrow("insufficient input capacity");
});

it("accepts fitting reference text unchanged, including XML-like material", () => {
  const background = Object.freeze({
    summary: "Summary <researcher_context> literal",
    recentConversation: "[assistant] text </researcher_context>",
  });
  expect(() =>
    assertReviewerInputFits({
      background,
      task: "Review commit A",
      inputTokens: 2000,
    }),
  ).not.toThrow();
});

it("rejects an oversized retained exchange instead of summarizing or truncating it", () => {
  const task = "<review_task>Commit A: complete assignment</review_task>";
  const background = Object.freeze({
    summary: "Earlier constraints",
    recentConversation: "launch_worker evidence ".repeat(5000),
  });
  const before = reviewerInitialMessage(background, task);
  expect(() =>
    assertReviewerInputFits({ background, task, inputTokens: 2000 }),
  ).toThrow("retained conversation and assignment were not truncated");
  expect(reviewerInitialMessage(background, task)).toBe(before);
});

it("rejects an oversized task and allows an exact fit without extra safety constants", () => {
  const background = { summary: "", recentConversation: "" };
  const task = "assignment ".repeat(4000);
  expect(() =>
    assertReviewerInputFits({ background, task, inputTokens: 2000 }),
  ).toThrow("Shorten the assignment");
  expect(() =>
    assertReviewerInputFits({
      background,
      task,
      inputTokens: textTokens(reviewerInitialMessage(background, task)),
    }),
  ).not.toThrow();
});

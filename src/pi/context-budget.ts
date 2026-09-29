import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { reviewerInitialMessage } from "../roles/prompts.js";
import type {
  ReviewerBackground,
  Summarize,
  SummaryRequest,
} from "./context.js";

/** Use Pi's estimate; this is not an exact provider tokenizer. */
export function textTokens(content: string): number {
  return estimateTokens({ role: "user", content, timestamp: 0 });
}
export function summaryInput(request: SummaryRequest): string {
  return (
    (request.previousSummary
      ? `Previous summary:\n${request.previousSummary}\n\n`
      : "") + request.conversation
  );
}

/** Reduce oversized source material in bounded pieces before asking for its final summary. */
export async function summarizeWithinWindow(
  request: SummaryRequest,
  summarize: Summarize,
  contextWindow: number,
): Promise<string> {
  const budget =
    contextWindow - request.maxTokens - textTokens(request.instructions);
  if (budget <= 0)
    throw new Error(
      "Summary instructions and output reserve leave insufficient input capacity for this model.",
    );
  const reduce = async (conversation: string): Promise<string> => {
    request.signal?.throwIfAborted();
    if (textTokens(conversation) <= budget) {
      const summary = await summarize({
        ...request,
        previousSummary: undefined,
        conversation,
      });
      if (!summary.trim())
        throw new Error("Summary generation returned empty text.");
      return summary;
    }
    // Split plain reference text only, not session records or XML structures.
    // Avoid dividing a UTF-16 surrogate pair at the boundary.
    let middle = Math.floor(conversation.length / 2);
    if (middle && /[\uD800-\uDBFF]/.test(conversation[middle - 1]!)) middle--;
    if (!middle)
      throw new Error("Summary source cannot fit the model's input capacity.");
    const first = await reduce(conversation.slice(0, middle));
    const second = await reduce(conversation.slice(middle));
    const combined = `${first}\n\n${second}`;
    if (textTokens(combined) >= textTokens(conversation))
      throw new Error(
        "Summary did not reduce oversized context; use a larger context window or smaller summary output budget.",
      );
    return reduce(combined);
  };
  return reduce(summaryInput(request));
}

/** Match Pi's configured context budget without shortening retained dialogue. */
export function assertReviewerInputFits(options: {
  background: ReviewerBackground;
  task: string;
  inputTokens: number;
}): void {
  const empty = { summary: "", recentConversation: "" };
  if (
    textTokens(reviewerInitialMessage(empty, options.task)) >
    options.inputTokens
  )
    throw new Error(
      "Reviewer assignment and system/tool definitions exceed the model context budget. Shorten the assignment, adjust roles.reviewer.compaction.reserveTokens, or select a model with a larger context window.",
    );
  if (
    textTokens(reviewerInitialMessage(options.background, options.task)) >
    options.inputTokens
  )
    throw new Error(
      "Reviewer summary, retained conversation and assignment exceed the model context budget. Adjust roles.reviewer.compaction.keepRecentTokens/reserveTokens or select a model with a larger context window. The retained conversation and assignment were not truncated.",
    );
}

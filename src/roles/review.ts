import type { Review } from "../protocol/index.js";

export type ReviewResult = Pick<Review, "feedback">;
/** Validate transport only. Never interpret a decision or headings in Markdown. */
export function parseReviewResult(parsed: unknown): ReviewResult {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Reviewer feedback must be an object.");
  const value = parsed as Record<string, unknown>;
  if (typeof value.feedback !== "string" || !value.feedback.trim())
    throw new Error("Reviewer returned empty or invalid feedback.");
  return { feedback: value.feedback };
}

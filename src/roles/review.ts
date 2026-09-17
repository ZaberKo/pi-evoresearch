import type { Review } from "../protocol/index.js";

export type ReviewResult = Pick<Review, "verdict" | "feedback">;
export const VERDICTS = ["pass", "repair_required", "needs_decision"] as const;
const VERDICT_LINE = /^(?:#{1,6}\s*)?verdict:\s*(pass|repair_required|needs_decision)\s*$/i;

/** One contract for model output, the control endpoint and persisted reviews. */
export function parseReviewResult(parsed: unknown): ReviewResult {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Reviewer verdict must be an object.");
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.verdict !== "string" ||
    !(VERDICTS as readonly string[]).includes(value.verdict) ||
    typeof value.feedback !== "string" ||
    !value.feedback.trim()
  )
    throw new Error("Reviewer returned an invalid verdict or empty findings.");
  return {
    verdict: value.verdict as ReviewResult["verdict"],
    feedback: value.feedback,
  };
}

/**
 * The Reviewer ends with Markdown whose first line is `Verdict: <verdict>`
 * (optionally as a heading); everything after it is the findings text.
 */
export function parseReviewText(text: string): ReviewResult {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n");
  const match = VERDICT_LINE.exec(lines[0] ?? "");
  if (!match)
    throw new Error(
      "Reviewer must finish with Markdown whose first line is `Verdict: pass`, `Verdict: repair_required` or `Verdict: needs_decision`.",
    );
  return parseReviewResult({
    verdict: match[1]!.toLowerCase(),
    feedback: lines.slice(1).join("\n").trim(),
  });
}

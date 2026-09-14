import type { Review } from "../protocol/index.js";

export type ReviewResult = Pick<Review, "verdict" | "feedback" | "evidence">;

/** One contract for model output, the control endpoint and persisted reviews. */
export function parseReviewResult(parsed: unknown): ReviewResult {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Reviewer verdict must be an object.");
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.verdict !== "string" ||
    !["pass", "repair_required", "needs_decision"].includes(value.verdict) ||
    typeof value.feedback !== "string" ||
    !value.feedback.trim() ||
    !Array.isArray(value.evidence) ||
    value.evidence.some((e) => typeof e !== "string" || !e.trim())
  )
    throw new Error(
      "Reviewer returned an invalid verdict, feedback or evidence.",
    );
  if (value.verdict === "pass" && !value.evidence.length)
    throw new Error(
      "Reviewer cannot pass implementation without evidence references.",
    );
  return {
    verdict: value.verdict as ReviewResult["verdict"],
    feedback: value.feedback,
    evidence: value.evidence as string[],
  };
}

export function parseReviewText(text: string): ReviewResult {
  const raw = text
    .trim()
    .replace(/^\x60\x60\x60(?:json)?\s*/i, "")
    .replace(/\s*\x60\x60\x60$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Reviewer must finish with one valid JSON verdict object.");
  }
  return parseReviewResult(parsed);
}

import type { Review } from "../protocol/index.js";

export function reviewerFeedback(review: Review): string {
  return `Reviewer: ${review.reviewer_id}
Commit: ${review.reviewed_commit}
Decision: ${review.decision}

Reviewer's feedback:
<reviewer_feedback>
${review.feedback}
</reviewer_feedback>`;
}

export type ReviewResult = Pick<Review, "feedback"> & {
  decision: NonNullable<Review["decision"]>;
};
/** Validate transport only. Never interpret a decision or headings in Markdown. */
export function parseReviewResult(parsed: unknown): ReviewResult {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Reviewer feedback must be an object.");
  const value = parsed as Record<string, unknown>;
  if (typeof value.feedback !== "string" || !value.feedback.trim())
    throw new Error("Reviewer returned empty or invalid feedback.");
  if (value.decision !== "approved" && value.decision !== "changes_requested")
    throw new Error("Reviewer must explicitly approve or request changes.");
  return {
    feedback: value.feedback,
    decision: value.decision,
  };
}

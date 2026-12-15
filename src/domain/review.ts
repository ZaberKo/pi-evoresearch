import type { Review } from "../protocol/index.js";

/** API failure suspends the same review rather than closing its request. */
export function isReviewActive(review: Pick<Review, "status">): boolean {
  return review.status === "running" || review.status === "api_error";
}

/** Only a completed decision is a resume point. A failed attempt may have
 * appended to the same JSONL even if it never published a session reference. */
export function reviewerHistory(reviews: Review[], reviewerId: string) {
  let latest: Review | undefined;
  for (let i = reviews.length - 1; i >= 0; i--) {
    const review = reviews[i]!;
    if (review.reviewer_id !== reviewerId) continue;
    latest ??= review;
    if (review.status === "completed" && review.session?.leaf_id)
      return { latest, session: review.session, fork: review !== latest };
  }
  return { latest, session: null, fork: false };
}

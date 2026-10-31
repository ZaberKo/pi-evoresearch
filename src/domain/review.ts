import type { Review } from "../protocol/index.js";

/** API failure suspends the same review rather than closing its request. */
export function isReviewActive(review: Pick<Review, "status">): boolean {
  return review.status === "running" || review.status === "api_error";
}

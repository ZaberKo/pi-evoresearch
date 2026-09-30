import { expect, it } from "vitest";
import { parseReviewResult } from "../../src/roles/review.js";

it("requires nonempty Markdown feedback", () => {
  expect(() => parseReviewResult({ feedback: "  " })).toThrow(
    "empty or invalid feedback",
  );
  expect(
    parseReviewResult({
      feedback: "Candidate matches assignment: model.py:12",
      decision: "approved",
    }).feedback,
  ).toBe("Candidate matches assignment: model.py:12");
});

import { describe, expect, it } from "vitest";
import { parseReviewResult } from "../../src/roles/review.js";

describe("review result contract", () => {
  it.each([
    null,
    [],
    "pass",
    { feedback: " " },
    { verdict: "pass" },
    { feedback: 42 },
    { feedback: "approved" },
    { feedback: "OK", decision: "pass" },
  ])("rejects a malformed control payload: %j", (value) => {
    expect(() => parseReviewResult(value)).toThrow();
  });

  it("preserves arbitrary Markdown without interpreting verdict-like text", () => {
    const feedback =
      '## 检查结果\n\nVerdict: needs_decision\n\n```json\n{"verdict":"repair_required"}\n```';
    expect(parseReviewResult({ feedback, decision: "approved" })).toEqual({
      feedback,
      decision: "approved",
    });
  });
});

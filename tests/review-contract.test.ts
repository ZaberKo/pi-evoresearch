import { describe, expect, it } from "vitest";
import { parseReviewResult, parseReviewText } from "../src/roles/review.js";

describe("review result contract", () => {
  it.each([
    null,
    [],
    "pass",
    { verdict: ["pass"], feedback: "Finding" },
    { verdict: "unknown", feedback: "Finding" },
    { verdict: "pass", feedback: " " },
    { verdict: "pass" },
    { verdict: "pass", feedback: 42 },
  ])("rejects a malformed control payload: %j", (value) => {
    expect(() => parseReviewResult(value)).toThrow();
  });

  it("reads the verdict line and keeps the remaining Markdown as findings", () => {
    const text =
      "# Verdict: pass\n\n## Findings\n\n- `src/model.js:12` applies the proposed change.\n- No file outside the modification scope changed.\n";
    expect(parseReviewText(text)).toEqual({
      verdict: "pass",
      feedback:
        "## Findings\n\n- `src/model.js:12` applies the proposed change.\n- No file outside the modification scope changed.",
    });
    expect(
      parseReviewText("Verdict: REPAIR_REQUIRED\r\nThe evaluator's metric formula changed."),
    ).toEqual({
      verdict: "repair_required",
      feedback: "The evaluator's metric formula changed.",
    });
  });

  it.each([
    "The implementation looks right.\n\nVerdict: pass",
    "Verdict: approved\n\nFindings",
    "Verdict: pass",
    "Verdict: pass\n\n   \n",
    "```json\n{\"verdict\":\"pass\",\"feedback\":\"Finding\"}\n```",
  ])("rejects model text without a leading verdict line and findings: %j", (text) => {
    expect(() => parseReviewText(text)).toThrow();
  });

  it("allows a blocked review to explain the conflict without code references", () => {
    expect(
      parseReviewText("Verdict: needs_decision\n\nThe assignment is ambiguous."),
    ).toEqual({
      verdict: "needs_decision",
      feedback: "The assignment is ambiguous.",
    });
  });
});

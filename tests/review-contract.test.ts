import { describe, expect, it } from "vitest";
import { parseReviewResult, parseReviewText } from "../src/roles/review.js";

describe("review result contract", () => {
  it.each([
    null,
    [],
    "pass",
    { verdict: ["pass"], feedback: "Finding", evidence: [] },
    { verdict: ["needs_decision"], feedback: "Finding", evidence: [] },
    { verdict: "unknown", feedback: "Finding", evidence: ["src/model.js"] },
    { verdict: "pass", feedback: " ", evidence: ["src/model.js"] },
    { verdict: "pass", feedback: "Finding", evidence: [] },
    { verdict: "pass", feedback: "Finding", evidence: [" "] },
    { verdict: "pass", feedback: "Finding", evidence: [42] },
  ])("rejects malformed or unsupported evidence: %j", (value) => {
    expect(() => parseReviewResult(value)).toThrow();
    expect(() => parseReviewText(JSON.stringify(value))).toThrow();
  });

  it("accepts a grounded pass from fenced model text or a control payload", () => {
    const result = {
      verdict: "pass",
      feedback: "Candidate implements the assignment.",
      evidence: ["abc123:src/model.js"],
    };
    expect(
      parseReviewText(
        "\x60\x60\x60json\n" + JSON.stringify(result) + "\n\x60\x60\x60",
      ),
    ).toEqual(result);
    expect(
      parseReviewResult({ ...result, candidate_commit: "abc123" }),
    ).toEqual(result);
  });

  it("allows a blocked review to explain missing evidence without inventing references", () => {
    const result = {
      verdict: "needs_decision",
      feedback: "The assignment is ambiguous.",
      evidence: [],
    };
    expect(parseReviewResult(result)).toEqual(result);
    expect(() =>
      parseReviewText("The result is " + JSON.stringify(result)),
    ).toThrow("one valid JSON");
  });
});

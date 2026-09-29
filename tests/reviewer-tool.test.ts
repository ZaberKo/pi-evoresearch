import { expect, it } from "vitest";
import { roleTools } from "../src/runner/tools.js";
import { roleInstructions } from "../src/roles/prompts.js";

it("Reviewer finishes with native final Markdown, with a separate explicit decision", () => {
  const tools = roleTools({ role: "reviewer" } as Parameters<
    typeof roleTools
  >[0]);
  expect(tools.map((t) => t.name)).toEqual([
    "approve_review",
    "request_changes",
  ]);
  const prompt = roleInstructions("reviewer");
  expect(prompt).toContain(
    "end your turn with your review findings as Markdown",
  );
  expect(prompt).not.toContain("verdict");
  expect(prompt).not.toContain("submit_review");
});

it.each([undefined, null, "null", "saved-reviewer"])(
  "returns readable review feedback without exposing round IDs (%s)",
  async (reviewerId) => {
    const calls: Record<string, unknown>[] = [];
    const tools = roleTools({
      role: "worker",
      worker: { worker_id: "worker" },
      activity: { count: () => 0 },
      handle: () => ({ manager: { getSessionId: () => "session" } }),
      rpc: async (_method: string, args: Record<string, unknown>) => {
        calls.push(args);
        return {
          result: {
            review_id: "internal-round",
            reviewer_id: "saved-reviewer",
            candidate_commit: "abc",
            decision: "approved",
            feedback: '## Feedback\n\nQuotes " and \\ stay intact.',
          },
        };
      },
    } as unknown as Parameters<typeof roleTools>[0]);
    const review = tools.find((t) => t.name === "request_review")!;
    const response = await review.execute(
      "call",
      reviewerId === undefined ? {} : { reviewer_id: reviewerId },
      undefined,
      undefined,
      {} as never,
    );
    expect(calls[0]!.reviewer_id).toBe(reviewerId ?? null);
    const text = response.content[0] as { text: string };
    expect(text.text).toBe(
      'Reviewer: saved-reviewer\nCommit: abc\nDecision: approved\n\n## Feedback\n\nQuotes " and \\ stay intact.',
    );
    expect(JSON.stringify(response)).not.toContain("internal-round");
  },
);

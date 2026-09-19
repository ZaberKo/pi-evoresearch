import { expect, it } from "vitest";
import { roleTools } from "../src/runner/tools.js";
import { roleInstructions } from "../src/roles/prompts.js";

it("Reviewer finishes with native final Markdown, without a decision tool", () => {
  const tools = roleTools({ role: "reviewer" } as Parameters<
    typeof roleTools
  >[0]);
  expect(tools).toEqual([]);
  const prompt = roleInstructions("reviewer");
  expect(prompt).toContain(
    "end your turn with your review findings as Markdown",
  );
  expect(prompt).not.toContain("verdict");
  expect(prompt).not.toContain("submit_review");
});

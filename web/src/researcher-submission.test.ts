import { expect, it } from "vitest";
import { researcherSubmission } from "./researcher-submission";

it("routes compact with optional instructions instead of sending it as chat", () => {
  expect(researcherSubmission(" /compact ", "queue")).toEqual({
    command: "compact",
    args: { target: "researcher", instructions: undefined },
  });
  expect(
    researcherSubmission(
      "/compact Keep measurements\nand pending work",
      "steer",
    ),
  ).toEqual({
    command: "compact",
    args: {
      target: "researcher",
      instructions: "Keep measurements\nand pending work",
    },
  });
});
it("keeps ordinary messages and rejects unsupported slash commands", () => {
  expect(researcherSubmission("Continue comparing results", "steer")).toEqual({
    command: "message",
    args: {
      text: "Continue comparing results",
      mode: "steer",
      target: "researcher",
    },
  });
  expect(() => researcherSubmission("/compactly", "queue")).toThrow(
    "supports /compact",
  );
});

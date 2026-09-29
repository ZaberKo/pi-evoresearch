import { expect, it } from "vitest";
import { researcherSubmission } from "./researcher-submission";

it("forwards compact and its instructions to the Researcher command handler", () => {
  expect(researcherSubmission(" /compact ", "queue")).toEqual({
    command: "message",
    args: { target: "researcher", text: "/compact", mode: "queue" },
  });
  expect(
    researcherSubmission(
      "/compact Keep measurements\nand pending work",
      "steer",
    ),
  ).toEqual({
    command: "message",
    args: {
      target: "researcher",
      text: "/compact Keep measurements\nand pending work",
      mode: "steer",
    },
  });
});
it("forwards ordinary messages and extension commands through the same path", () => {
  expect(researcherSubmission("Continue comparing results", "steer")).toEqual({
    command: "message",
    args: {
      text: "Continue comparing results",
      mode: "steer",
      target: "researcher",
    },
  });
  expect(researcherSubmission("/plugin-command", "queue")).toEqual({
    command: "message",
    args: { text: "/plugin-command", mode: "queue", target: "researcher" },
  });
});

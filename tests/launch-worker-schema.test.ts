import { expect, it } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { roleTools } from "../src/runner/tools.js";

const tool = roleTools({ role: "researcher" } as Parameters<
  typeof roleTools
>[0]).find((tool) => tool.name === "launch_worker")!;
function validate(parent_worker_id: string | null) {
  return validateToolArguments(tool, {
    type: "toolCall",
    id: "launch",
    name: "launch_worker",
    arguments: {
      parent_worker_id,
      description: "Explore a new direction",
      assignment: "Investigate the proposal",
    },
  });
}
it("preserves JSON null as the baseline through Pi's actual argument validator", () => {
  expect(validate(null)).toMatchObject({ parent_worker_id: null });
  expect(validate("abcdefghijkl")).toMatchObject({
    parent_worker_id: "abcdefghijkl",
  });
});
it.each(["null", "baseline", ""])("rejects the invalid parent string %j", (parent) => {
  expect(() => validate(parent)).toThrow(/parent_worker_id/);
});

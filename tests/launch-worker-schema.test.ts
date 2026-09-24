import { expect, it, vi } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { roleTools } from "../src/runner/tools.js";

const tool = roleTools({ role: "researcher" } as Parameters<
  typeof roleTools
>[0]).find((tool) => tool.name === "launch_worker")!;
function validate(parent_worker_id?: string | null) {
  return validateToolArguments(tool, {
    type: "toolCall",
    id: "launch",
    name: "launch_worker",
    arguments: {
      ...(parent_worker_id === undefined ? {} : { parent_worker_id }),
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
it("requires an explicit parent even for baseline", () => {
  expect(tool.parameters).toMatchObject({
    required: ["parent_worker_id", "description", "assignment"],
  });
  expect(() => validate()).toThrow(/parent_worker_id/);
});
it.each([null, "a01b89cdefgh"])(
  "passes parent %j through validation and execution to the supervisor",
  async (parent) => {
    const rpc = vi.fn().mockResolvedValue({ result: { worker_id: "new" } });
    const launch = roleTools({
      role: "researcher",
      isClosing: () => false,
      handle: () => ({
        manager: {
          getLeafId: () => null,
          getSessionFile: () => "/tmp/researcher.jsonl",
          getSessionId: () => "researcher-session",
        },
      }),
      rpc,
    } as unknown as Parameters<typeof roleTools>[0]).find(
      (tool) => tool.name === "launch_worker",
    )!;
    await launch.execute(
      "launch",
      validate(parent),
      undefined,
      undefined,
      {} as never,
    );
    expect(rpc).toHaveBeenCalledWith(
      "launch",
      expect.objectContaining({ parent_worker_id: parent }),
      "launch:researcher-session:launch",
    );
  },
);
it.each(["null", "baseline", "", "not-a-worker"])(
  "preserves parent string %j for a readable supervisor error instead of a regex error",
  (parent) => {
    expect(validate(parent)).toMatchObject({ parent_worker_id: parent });
  },
);

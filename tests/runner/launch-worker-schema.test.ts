import { expect, it, vi } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { queryTools } from "../../src/roles/query-tools.js";
import { roleTools } from "../../src/runner/tools.js";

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
it.each([
  [null, null],
  ["null", null],
  ["a01b89cdefgh", "a01b89cdefgh"],
  ["NULL", "NULL"],
  [" null", " null"],
  ["null ", "null "],
  ["None", "None"],
  ["baseline", "baseline"],
  ["", ""],
  ["not-a-worker", "not-a-worker"],
])(
  "sends parent %j as %j without changing the recorded tool arguments",
  async (parent, expected) => {
    const rpc = vi.fn().mockResolvedValue({ result: { worker_id: "new" } });
    const launch = roleTools({
      role: "researcher",
      isClosing: () => false,
      handle: () => ({
        manager: {
          getLeafId: () => null,
          getSessionFile: () => "/tmp/researcher.jsonl",
          getSessionId: () => "researcher-session",
          getEntries: () => [],
        },
      }),
      rpc,
    } as unknown as Parameters<typeof roleTools>[0]).find(
      (tool) => tool.name === "launch_worker",
    )!;
    const args = Object.freeze(validate(parent));
    await launch.execute("launch", args, undefined, undefined, {} as never);
    expect(rpc).toHaveBeenCalledWith(
      "launch",
      expect.objectContaining({ parent_worker_id: expected }),
      "launch:researcher-session:launch",
    );
    expect(args.parent_worker_id).toBe(parent);
  },
);
it.each(["null", "baseline", "", "not-a-worker"])(
  "preserves parent string %j during schema validation",
  (parent) => {
    expect(validate(parent)).toMatchObject({ parent_worker_id: parent });
  },
);

it.each(["", " \n "])("allows a blank refresh handoff %j", (handoff) => {
  const refresh = roleTools({ role: "researcher" } as Parameters<
    typeof roleTools
  >[0]).find((tool) => tool.name === "refresh_researcher")!;
  expect(
    validateToolArguments(refresh, {
      type: "toolCall",
      id: "refresh",
      name: "refresh_researcher",
      arguments: { handoff },
    }),
  ).toEqual({ handoff });
});

it.each([
  [
    "launch_worker",
    {
      parent_worker_id: null,
      description: "x",
      assignment: "proposal",
      extra: true,
    },
  ],
  ["list_workers", { filter: { status: "completed" } }],
  ["get_result_frontier", { filters: {} }],
] as const)(
  "rejects invalid %s arguments instead of silently accepting them",
  (name, args) => {
    const tools = [
      ...roleTools({ role: "researcher" } as Parameters<typeof roleTools>[0]),
      ...queryTools({} as Parameters<typeof queryTools>[0]),
    ];
    const current = tools.find((t) => t.name === name)!;
    expect(() =>
      validateToolArguments(current, {
        type: "toolCall",
        id: "check",
        name,
        arguments: args,
      }),
    ).toThrow("Validation failed");
  },
);

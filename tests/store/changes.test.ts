import { describe, it, expect } from "vitest";
import {
  changesBetween,
  applyChangesInPlace,
} from "../../src/store/changes.js";

describe("event JSON changes", () => {
  it("round trips creation, nested edits, null, removed keys and arrays without copying unchanged text", () => {
    const before = {
      description: "Explore the assigned research direction",
      assignment: { content: "large immutable assignment" },
      result: { primary: { loss: 3 }, auxiliary: { note: "old", remove: 1 } },
      selected_runs: [1],
    };
    const after = {
      ...before,
      result: { primary: { loss: 2 }, auxiliary: { note: null } },
      selected_runs: [1, 2],
    };
    const delta = changesBetween(before, after);
    expect(JSON.stringify(delta)).not.toContain("large immutable assignment");
    expect(delta).toContainEqual({
      operation: "remove",
      path: ["result", "auxiliary", "remove"],
    });
    expect(delta).toContainEqual({
      operation: "set",
      path: ["result", "auxiliary", "note"],
      value: null,
    });
    expect(applyChangesInPlace(structuredClone(before), delta)).toEqual(after);
    expect(
      applyChangesInPlace(undefined, changesBetween(undefined, before)),
    ).toEqual(before);
    expect(before.result.auxiliary.note).toBe("old");
  });
  it("handles literal keys and does not mutate object prototypes", () => {
    const before = JSON.parse('{"__proto__":{"safe":1},"a.b/c\\\"":{"x":1}}');
    const after = JSON.parse('{"__proto__":{"safe":2},"a.b/c\\\"":{"x":null}}');
    expect(
      applyChangesInPlace(
        structuredClone(before),
        changesBetween(before, after),
      ),
    ).toEqual(after);
    expect(({} as any).safe).toBeUndefined();
    expect(changesBetween({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([]);
  });
});

it("only replaces changed subtrees and never aliases event payloads", () => {
  const before = { assignment: { content: "retained" }, result: { loss: 2 } };
  const assignment = before.assignment;
  const delta = changesBetween(before, {
    ...before,
    result: { loss: 1, values: [1, 2] },
  });
  const after = applyChangesInPlace<
    typeof before & { result: { loss: number; values: number[] } }
  >(before as any, delta);
  expect(after).toBe(before);
  expect(after.assignment).toBe(assignment);
  after.result.values.push(3);
  expect(delta.find((change) => change.path.at(-1) === "values")).toEqual({
    operation: "set",
    path: ["result", "values"],
    value: [1, 2],
  });
});

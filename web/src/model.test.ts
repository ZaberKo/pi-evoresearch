import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { describe, expect, it } from "vitest";
import type { Objective, Worker, Snapshot } from "../../src/protocol";
import {
  ancestors,
  frontier,
  normalize,
  sessionText,
  treePositions,
  validWorkers,
  rangesAt,
  completed,
  compactNumber,
  display,
} from "./model";
const objectives: Objective[] = [
  { key: "accuracy", direction: "max", description: "" },
  { key: "latency", direction: "min", description: "" },
];
const worker = (
  id: string,
  accuracy: number,
  latency: number,
  parent: string | null = null,
): Worker =>
  ({
    worker_id: id,
    status: "completed",
    parent_worker_id: parent,
    created_at: Number(id) || 0,
    finished_at: Number(id) || 1,

    result: {
      ...{ primary: { accuracy, latency }, auxiliary: {} },
      selected_runs: [1],
    },
  }) as unknown as Worker;
describe("measured population semantics", () => {
  it("retains all trade-offs and excludes dominated results", () => {
    const ws = [
      worker("1", 0.9, 4),
      worker("2", 0.8, 2),
      worker("3", 0.8, 5),
      worker("4", 0.9, 4),
    ];
    expect(frontier(ws, objectives).map((w) => w.worker_id)).toEqual([
      "1",
      "2",
      "4",
    ]);
  });
  it("does not treat unmeasured or incomplete results as zero", () => {
    const w = worker("1", 1, 1);
    w.status = "evaluating";
    const missing = worker("2", 1, NaN);
    const unaccepted = { ...worker("4", 1, 1), finished_at: null };
    expect(validWorkers([w, missing, unaccepted], objectives)).toEqual([]);
    expect(frontier([unaccepted], objectives)).toEqual([]);
    expect(frontier([worker("3", 1, 2)], [])).toEqual([]);
  });
  it("lays out append-only candidates without moving existing nodes", () => {
    const first = [worker("1", 1, 1), worker("2", 2, 2, "1")];
    const before = treePositions(first);
    const after = treePositions([...first, worker("3", 3, 3)]);
    for (const w of first)
      expect(after.get(w.worker_id)).toEqual(before.get(w.worker_id));
  });
  it("guards cyclic ancestry when browsing damaged data", () => {
    expect(
      ancestors("1", [worker("1", 1, 1, "2"), worker("2", 2, 2, "1")]),
    ).toEqual(new Set(["1", "2"]));
  });
  it("centers equal values and preserves out-of-range indicators", () => {
    expect(normalize(3, [3, 3], "max")).toBe(0.5);
    expect(normalize(1, [0, 2], "min")).toBe(0.5);
    expect(normalize(4, [0, 2], "max")).toBe(2);
  });
  it("normalizes finite extremes without overflowing the range width", () => {
    const limit = Number.MAX_VALUE;
    expect(normalize(-limit, [-limit, limit], "max")).toBe(0);
    expect(normalize(0, [-limit, limit], "max")).toBe(0.5);
    expect(normalize(limit, [-limit, limit], "max")).toBe(1);
    expect(normalize(limit, [-limit, limit], "min")).toBe(0);
  });
  it("reads native Pi message text without HTML execution", () => {
    expect(
      sessionText([
        {
          id: "x",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "<script>x</script>" },
              { type: "toolCall", name: "bash", arguments: { command: "ls" } },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        id: "x",
        role: "assistant",
        text: '<script>x</script>\nbash\n{\n  "command": "ls"\n}',
      },
    ]);
  });
  it("does not borrow future normalization bounds when replay moves backward", () => {
    const past = {
      task: { primary: objectives },
      as_of_seq: 3,
      workers: [worker("1", 0.8, 2)],
      research: {
        baseline: {
          result: {
            selected_runs: [1],
            primary: { accuracy: 0.8, latency: 2 },
            auxiliary: {},
          },
        },
        ...researchFixtureDocuments({ primary: objectives }),
      },
    } as unknown as Snapshot;
    const future = {
      seq: 9,
      ranges: {
        accuracy: [0, 1] as [number, number],
        latency: [0, 100] as [number, number],
      },
    };
    const frame = rangesAt(past, future);
    expect(frame.seq).toBe(3);
    expect(frame.ranges.latency).toEqual([2, 2]);
    expect(
      rangesAt(
        {
          ...past,
          as_of_seq: 4,
          workers: [...past.workers, worker("2", 0.9, 1)],
        },
        frame,
      ),
    ).toBe(frame);
  });
  it("marks new out-of-range values beyond an initially equal axis", () => {
    expect(normalize(4, [3, 3], "max")).toBeGreaterThan(1);
    expect(normalize(2, [3, 3], "max")).toBeLessThan(0);
  });
  it("orders valid completions by finish time and stable ID and never counts repairs twice", () => {
    const first = {
      ...worker("2", 0.8, 2),

      finished_at: 10,
    };
    const second = {
      ...worker("1", 0.9, 3),

      finished_at: 10,
    };
    expect(
      completed([second, first], objectives).map((w) => w.worker_id),
    ).toEqual(["1", "2"]);
  });

  it("distinguishes a recorded null observation from an absent measurement", () => {
    expect(display(null)).toBe("null");
    expect(display(undefined)).toBe("Not measured");
    expect(display(false)).toBe("false");
    expect(display(0)).toBe("0");
  });

  it("formats compact chart numbers without changing precise evidence values", () => {
    expect(compactNumber(0.8500000000000001)).toBe("0.85");
    expect(display(0.8500000000000001)).toBe("0.8500000000000001");
  });
});

import { describe, it, expect } from "vitest";
import type { Worker, Objective } from "../src/protocol/index.js";
import { paretoFront, hypervolume } from "../src/domain/frontier.js";
const worker = (id: string, x: number, y: number, status = "completed") =>
  ({
    worker_id: id,
    status,
    completed_seq: status === "completed" ? 1 : null,
    metrics: { primary: { x, y }, auxiliary: {} },
  }) as unknown as Worker;
describe("Pareto population", () => {
  const objectives: Objective[] = [
    { key: "x", direction: "max", description: "" },
    { key: "y", direction: "min", description: "" },
  ];
  it("preserves every non-dominated candidate and equal-score ties", () => {
    const population = [
      worker("a", 1, 1),
      worker("b", 2, 2),
      worker("c", 3, 3),
      worker("dominated", 1, 2),
      worker("tie", 2, 2),
      worker("failed", 9, 0, "failed"),
      worker("invalid", NaN, 0),
    ];
    expect(paretoFront(population, objectives).map((w) => w.worker_id)).toEqual(
      ["a", "b", "c", "tie"],
    );
  });
  it("excludes results without a valid acceptance sequence", () => {
    const invalid = [null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(
      (completed_seq) => ({ ...worker("invalid", 100, 0), completed_seq }),
    );
    expect(
      paretoFront([...invalid, worker("valid", 1, 1)], objectives).map(
        (w) => w.worker_id,
      ),
    ).toEqual(["valid"]);
  });
  it("returns tied single-objective best values without counting missing metrics", () => {
    expect(
      paretoFront(
        [worker("a", 0, 0), worker("b", -1, 0), worker("c", 0, 5)],
        objectives.slice(0, 1),
      ).map((w) => w.worker_id),
    ).toEqual(["a", "c"]);
    expect(paretoFront([], objectives)).toEqual([]);
    expect(paretoFront([worker("a", 1, 1)], [])).toEqual([]);
  });
});
describe("fixed-reference hypervolume", () => {
  it("computes overlapping rectangles exactly and ignores dominated duplicates", () => {
    expect(
      hypervolume(
        [
          [1, 3],
          [2, 2],
        ],
        [4, 4],
      ),
    ).toBe(5);
    expect(
      hypervolume(
        [
          [1, 3],
          [2, 2],
          [2, 2],
          [3, 3],
        ],
        [4, 4],
      ),
    ).toBe(5);
  });
  it("computes overlapping cuboids exactly", () => {
    expect(
      hypervolume(
        [
          [0, 1, 1],
          [1, 0, 1],
          [1, 1, 0],
        ],
        [2, 2, 2],
      ),
    ).toBe(4);
    expect(hypervolume([[-2, -2, -2]], [0, 0, 0])).toBe(8);
  });
  it("handles empty sets and points outside the reference", () => {
    expect(hypervolume([], [1, 1])).toBe(0);
    expect(
      hypervolume(
        [
          [2, 0],
          [1, 0],
        ],
        [1, 1],
      ),
    ).toBe(0);
    expect(hypervolume([[0, 0, 0, 0]], [1, 1, 1, 1])).toBeNull();
  });
  it("rejects malformed geometry", () => {
    expect(() => hypervolume([[0]], [1, 1])).toThrow();
    expect(() => hypervolume([[Infinity, 0]], [1, 1])).toThrow();
    expect(() => hypervolume([[0, 0]], [NaN, 1])).toThrow();
  });
});

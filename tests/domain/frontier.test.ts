import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { describe, it, expect } from "vitest";
import type { Worker, Objective, Snapshot } from "../../src/protocol/index.js";
import {
  nonDominated,
  paretoFront,
  resultPoints,
} from "../../src/domain/frontier.js";
const worker = (id: string, x: number, y: number, status = "completed") =>
  ({
    worker_id: id,
    status,
    finished_at: 1,

    result: { ...{ primary: { x, y }, auxiliary: {} }, selected_runs: [1] },
  }) as unknown as Worker;
type TestAxis = { index: number; direction: "min" | "max" };

function pairwiseFront(points: number[][], axes: readonly TestAxis[]) {
  const complete = points.filter((point) =>
    axes.every(({ index }) => Number.isFinite(point[index])),
  );
  return complete.filter(
    (point) =>
      !complete.some(
        (other) =>
          axes.every(({ index, direction }) =>
            direction === "min"
              ? other[index]! <= point[index]!
              : other[index]! >= point[index]!,
          ) && axes.some(({ index }) => other[index] !== point[index]),
      ),
  );
}

describe("Pareto population", () => {
  const objectives: Objective[] = [
    { key: "x", direction: "max", description: "" },
    { key: "y", direction: "min", description: "" },
  ];
  it("ranks baseline alongside Workers without creating a Worker or consuming a completion", () => {
    const snapshot = {
      task: { primary: objectives },
      research: {
        created_at: 100,
        ...researchFixtureDocuments({ primary: objectives }),
        baseline: {
          commit: "base",
          result: {
            selected_runs: [1],
            primary: { x: 2, y: 2 },
            auxiliary: { note: "Measured baseline" },
          },
        },
      },
      workers: [
        worker("worse", 1, 3),
        worker("tie", 2, 2),
        worker("tradeoff", 3, 4),
      ],
    } as unknown as Snapshot;
    const points = resultPoints(snapshot);
    expect(points[0]).toMatchObject({
      id: "baseline",
      source: "baseline",
      worker_id: null,
      accepted_at: 100,
    });
    expect(points[0]).not.toHaveProperty("status");
    expect(paretoFront(points, objectives).map((p) => p.id)).toEqual([
      "baseline",
      "tie",
      "tradeoff",
    ]);
    expect(
      paretoFront(points, objectives.slice(0, 1)).map((p) => p.id),
    ).toEqual(["tradeoff"]);
    snapshot.workers = [];
    expect(
      paretoFront(resultPoints(snapshot), objectives).map((p) => p.id),
    ).toEqual(["baseline"]);
  });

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
  it("excludes results without a completion time", () => {
    const invalid = [null, NaN, Infinity].map((finished_at) => ({
      ...worker("invalid", 100, 0),
      finished_at,
    }));
    expect(
      paretoFront([...invalid, worker("valid", 1, 1)], objectives).map(
        (w) => w.worker_id,
      ),
    ).toEqual(["valid"]);
  });
  it("rejects second-objective ties with a worse first objective and handles extreme values", () => {
    const large = Number.MAX_VALUE;
    const population = [
      worker("only-ties-y", -large, 1),
      worker("best-x", large, 4),
      worker("better-y", 0, 1),
      worker("ties-both", 0, 1),
      worker("only-ties-x", 0, 4),
      worker("best-y", -large, -large),
    ];
    expect(paretoFront(population, objectives).map((w) => w.worker_id)).toEqual(
      ["best-x", "better-y", "ties-both", "best-y"],
    );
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
  it("keeps input order and skips holes in the candidate array", () => {
    const first = [1, 2];
    const second = [2, 1];
    const points: number[][] = [];
    points[1] = first;
    points[3] = second;
    const axes: TestAxis[] = [
      { index: 0, direction: "min" },
      { index: 1, direction: "min" },
    ];
    const measure = (point: number[], axis: TestAxis) => point[axis.index];
    expect(nonDominated(points, axes.slice(0, 1), measure)).toEqual([first]);
    expect(nonDominated(points, axes, measure)).toEqual([first, second]);
  });
  it("matches pairwise dominance with mixed directions, ties and missing values", () => {
    const points = Array.from({ length: 200 }, (_, i) => [
      i % 5,
      (i * 2 + Math.floor(i / 5)) % 9,
      (i * 3) % 17,
      (i * 4) % 21,
    ]);
    points.push([...points[16]!], [NaN, 0, 0, 0]);
    const axes = [
      { index: 0, direction: "max" },
      { index: 1, direction: "min" },
      { index: 2, direction: "max" },
      { index: 3, direction: "min" },
    ] as const;
    expect(
      nonDominated(points, [...axes], (point, axis) => point[axis.index]),
    ).toEqual(pairwiseFront(points, axes));
  });
  it.each([3, 4, 6, 10])(
    "keeps broad %i-objective frontiers exact after switching away from scanning",
    (dimensions) => {
      const axes: TestAxis[] = Array.from(
        { length: dimensions },
        (_, index) => ({
          index,
          direction: index % 2 ? "max" : "min",
        }),
      );
      const points = Array.from({ length: 1530 }, (_, row) => {
        // Permute the input, then give the first two objectives a tradeoff.
        // Each value of those objectives has three variants, with ties in the
        // indexed axes and some strictly worse final objectives.
        const i = (row * 157) % 1530;
        const group = Math.floor(i / 3);
        return axes.map(({ index, direction }) => {
          const value =
            index < 2
              ? index
                ? -group
                : group
              : index === dimensions - 1
                ? (group % 19) + Number(i % 3 === 2)
                : group % 23;
          return direction === "min" ? value : -value;
        });
      });
      points.push(
        points[0]!.slice(),
        [0, 1],
        points[1]!.map(() => Infinity),
      );
      expect(
        nonDominated(points, axes, (point, axis) => point[axis.index]),
      ).toEqual(pairwiseFront(points, axes));
    },
  );

  it.each([3, 4, 5])(
    "finds the only dominator across %i-objective index boundaries",
    (dimensions) => {
      const axes: TestAxis[] = Array.from(
        { length: dimensions },
        (_, index) => ({
          index,
          direction: index === 1 ? "max" : "min",
        }),
      );
      const point = (x: number, y: number, z: number) => [
        x,
        y,
        z,
        ...new Array<number>(dimensions - 3).fill(0),
      ];
      // These points are mutually nondominated and force the indexed path.
      const wideFront = Array.from({ length: 1_024 }, (_, i) => point(i, i, i));
      const probes = [31, 32, 63, 64, 255, 256, 511, 512, 1023].flatMap((i) => [
        // Only point i has both y >= i and z <= i. The next probe improves z,
        // so even that point fails to dominate it.
        point(1024 + i * 2, i, i),
        point(1025 + i * 2, i, i - 0.5),
      ]);
      const points = [
        ...probes,
        ...wideFront.reverse(),
        [...probes[0]!],
        [...probes[1]!],
      ];
      const result = nonDominated(points, axes, (row, axis) => row[axis.index]);
      const expected = pairwiseFront(points, axes);
      expect(result.map((row) => points.indexOf(row))).toEqual(
        expected.map((row) => points.indexOf(row)),
      );
    },
  );
});

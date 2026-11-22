import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { describe, it, expect } from "vitest";
import type { Worker, Objective, Snapshot } from "../../src/protocol/index.js";
import { paretoFront, resultPoints } from "../../src/domain/frontier.js";
const worker = (id: string, x: number, y: number, status = "completed") =>
  ({
    worker_id: id,
    status,
    finished_at: 1,

    result: { ...{ primary: { x, y }, auxiliary: {} }, selected_runs: [1] },
  }) as unknown as Worker;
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
});

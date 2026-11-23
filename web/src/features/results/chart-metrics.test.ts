import { researchFixtureDocuments } from "@evo/dev/fixture-spec.js";
import { describe, expect, it } from "vitest";
import type { Snapshot, Worker } from "@evo/protocol";
import {
  metricAxes,
  radarFraction,
  displayFrontier,
  metricPath,
  metricRangesAt,
  metricValue,
  progressPoints,
} from "./chart-metrics";
import { frontier, normalize, resultPoints } from "@/lib/model";

function snapshot(): Snapshot {
  return {
    task: {
      primary: [
        { key: "score", direction: "max" },
        { key: "latency", direction: "min" },
      ],
      auxiliary: [
        "energy",
        "text",
        "numericString",
        "null",
        "array",
        "object",
        "boolean",
        "nonfinite",
        "later",
      ].map((key) => ({ key })),
    },
    as_of_seq: 3,
    research: {
      baseline: {
        result: {
          selected_runs: [1],
          primary: { score: 8, latency: 7 },
          auxiliary: { energy: 50 },
        },
      },
      ...researchFixtureDocuments({
        primary: [
          { key: "score", direction: "max" },
          { key: "latency", direction: "min" },
        ],
        auxiliary: [
          "energy",
          "text",
          "numericString",
          "null",
          "array",
          "object",
          "boolean",
          "nonfinite",
          "later",
        ].map((key) => ({ key })),
      }),
    },
    workers: [
      {
        worker_id: "one",
        status: "completed",
        finished_at: 1,

        result: {
          ...{
            primary: { score: 10, latency: 5 },
            auxiliary: {
              energy: 0,
              text: "ok",
              numericString: "12",
              null: null,
              array: [1],
              object: { value: 1 },
              boolean: true,
              nonfinite: Infinity,
            },
          },
          selected_runs: [1],
        },
      },
      {
        worker_id: "two",
        status: "completed",
        finished_at: 1,

        result: {
          ...{
            primary: { score: 9, latency: 6 },
            auxiliary: { energy: 100 },
          },
          selected_runs: [1],
        },
      },
      {
        worker_id: "running",
        status: "running",

        result: {
          ...{
            primary: { score: 100, latency: 1 },
            auxiliary: { later: 99 },
          },
          selected_runs: [1],
        },
      },
    ],
  } as unknown as Snapshot;
}

describe("display metric axes", () => {
  it("places better min and max objectives outward/upward while auxiliary values increase", () => {
    const data = snapshot(),
      axes = metricAxes(data);
    const ranges = metricRangesAt(data, axes, null).ranges;
    const normalized = (key: string, value: number) => {
      const axis = axes.find((a) => a.key === key)!;
      return normalize(value, ranges[axis.id]!, axis.direction ?? "max");
    };
    expect(normalized("latency", 5)).toBe(1);
    expect(normalized("latency", 7)).toBe(0);
    expect(normalized("score", 10)).toBe(1);
    expect(normalized("score", 8)).toBe(0);
    expect(normalized("energy", 100)).toBe(1);
    expect(normalized("energy", 0)).toBe(0);
  });

  it("includes only finite numeric observations from accepted results and keeps source groups", () => {
    const data = snapshot();
    const axes = metricAxes(data);
    expect(axes.map((axis) => axis.id)).toEqual([
      "primary:score",
      "primary:latency",
      "auxiliary:energy",
    ]);
    expect(axes[2]!.direction).toBeUndefined();
    expect(metricValue(data.workers[0]!, axes[2]!)).toBe(0);
    expect(metricValue(data.workers[2]!, axes[2]!)).toBeUndefined();
    const energy = metricRangesAt(data, axes, null).ranges["auxiliary:energy"];
    expect(energy).toEqual([0, 100]);
    // A better auxiliary observation cannot rescue a dominated primary result.
    expect(
      frontier(data.workers, data.task.primary).map((w) => w.worker_id),
    ).toEqual(["one"]);
  });

  it("uses each Worker's research clock and skips the gap between research segments", () => {
    const data = snapshot();
    data.research.created_at = 10_000;
    data.timeline = [
      {
        research_id: "source",
        after_seq: 0,
        started_at: 1000,
        elapsed_before: 0,
      },
      {
        research_id: "fork",
        after_seq: 9,
        started_at: 10_000,
        elapsed_before: 2000,
      },
    ];
    Object.assign(data.workers[0]!, {
      research_id: "source",
      finished_at: 1500,
    });
    Object.assign(data.workers[1]!, {
      research_id: "fork",
      finished_at: 10_300,
    });
    expect(
      progressPoints(data).map(({ id, elapsed }) => [id, elapsed]),
    ).toEqual([
      ["baseline", 0],
      ["one", 500],
      ["two", 2300],
    ]);
  });

  it("keeps ranges fixed, adds newly measured axes, and discards future ranges on replay", () => {
    const past = snapshot();
    const original = metricRangesAt(past, metricAxes(past), null);
    const future = structuredClone(past);
    future.as_of_seq = 4;
    future.workers.push({
      ...future.workers[0]!,
      worker_id: "new",

      result: {
        ...{
          primary: { score: 100, latency: 1 },
          auxiliary: { energy: 1000, later: 30 },
        },
        selected_runs: [1],
      },
    });
    const extended = metricRangesAt(future, metricAxes(future), original);
    expect(extended.ranges["auxiliary:energy"]).toEqual([0, 100]);
    expect(extended.ranges["auxiliary:later"]).toEqual([30, 30]);
    expect(metricRangesAt(future, metricAxes(future), extended)).toBe(extended);
    const retainedAxes = metricAxes(past, {
      keep: new Set(["auxiliary:later"]),
    });
    const replay = metricRangesAt(past, retainedAxes, extended);
    expect(metricRangesAt(past, retainedAxes, replay)).toBe(replay);
    expect(replay.ranges).toEqual(original.ranges);
    expect(replay.ranges).not.toHaveProperty("auxiliary:later");
    const reset = metricRangesAt(future, metricAxes(future), null);
    expect(reset.ranges["auxiliary:energy"]).toEqual([0, 1000]);
  });

  it("renders a task that declares no auxiliary observations", () => {
    const data = snapshot();
    data.task.auxiliary = [];
    data.research.baseline.result.auxiliary = {};
    for (const w of data.workers) w.result!.auxiliary = {};
    const axes = metricAxes(data);
    expect(axes.map((axis) => axis.id)).toEqual([
      "primary:score",
      "primary:latency",
    ]);
    const ranges = metricRangesAt(data, axes, null).ranges;
    expect(Object.keys(ranges).sort()).toEqual([
      "primary:latency",
      "primary:score",
    ]);
    expect(
      axes.map(
        (axis) => metricValue(data.workers[0] as Worker, axis) !== undefined,
      ),
    ).toEqual([true, true]);
  });

  it("keeps baseline ranges before any Worker completes", () => {
    const data = snapshot();
    data.workers = [data.workers[2] as Worker];
    expect(metricRangesAt(data, metricAxes(data), null).ranges).toEqual({
      "primary:score": [8, 8],
      "primary:latency": [7, 7],
      "auxiliary:energy": [50, 50],
    });
  });

  it("breaks lines at missing values and only closes complete radar polygons", () => {
    const a = [1, 2],
      b = [3, 4],
      c = [5, 6];
    expect(metricPath([a, undefined, c])).toBe("M1,2  M5,6");
    expect(metricPath([a, undefined, c], true)).toBe("M1,2  M5,6 M5,6 L1,2");
    expect(metricPath([a, b, c], true)).toBe("M1,2 L3,4 L5,6 Z");
    expect(metricPath([a])).toBe("M1,2");
    expect(metricPath([])).toBe("");
  });
});

describe("baseline reference and display frontiers", () => {
  it("anchors positive, negative, zero and extreme baselines at the second ring", () => {
    for (const baseline of [
      0,
      -11.3,
      100,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
    ]) {
      for (const direction of ["min", "max"] as const) {
        expect(
          radarFraction(baseline, baseline, [baseline, baseline], direction),
        ).toBe(0.5);
      }
    }
    expect(radarFraction(-12, -11, [-12, -10], "min")).toBeGreaterThan(0.5);
    expect(radarFraction(-10, -11, [-12, -10], "min")).toBeLessThan(0.5);
    expect(radarFraction(1, 0, [-1, 1], "max")).toBeCloseTo(0.9);
    expect(radarFraction(-1, 0, [-1, 1], "max")).toBeCloseTo(0.1);
    expect(
      radarFraction(Number.MAX_VALUE, -Number.MAX_VALUE, [
        -Number.MAX_VALUE,
        Number.MAX_VALUE,
      ]),
    ).toBeCloseTo(0.9);
    // New results can exceed the frozen scale; the renderer clamps and marks them.
    expect(radarFraction(100, 0, [-1, 1])).toBeGreaterThan(1);
    expect(radarFraction(5, undefined, [0, 10], "min")).toBe(0.5);
  });

  it("computes the displayed frontier without changing the research frontier", () => {
    const data = snapshot(),
      points = resultPoints(data),
      axes = metricAxes(data);
    const energy = { ...axes[2]!, direction: "max" as const };
    expect(
      displayFrontier(points, [axes[0]!, energy]).map((p) => p.id),
    ).toEqual(["one", "two"]);
    expect(frontier(points, data.task.primary).map((p) => p.id)).toEqual([
      "one",
    ]);
    expect(displayFrontier(points, [axes[0]!, axes[2]!])).toEqual([]);
    expect(displayFrontier(points, [])).toEqual([]);
    const missing = structuredClone(points);
    // An unavailable observation cannot form a scalar axis.
    missing.find((p) => p.id === "two")!.result.auxiliary.energy = null;
    expect(
      displayFrontier(missing, [axes[0]!, energy]).map((p) => p.id),
    ).toEqual(["baseline", "one"]);
  });
});

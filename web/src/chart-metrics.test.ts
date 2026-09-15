import { describe, expect, it } from "vitest";
import type { Snapshot, Worker } from "../../src/protocol";
import {
  metricAxes,
  metricPath,
  metricRangesAt,
  metricValue,
} from "./chart-metrics";
import { frontier } from "./model";

function snapshot(): Snapshot {
  return {
    as_of_seq: 3,
    research: {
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
    },
    workers: [
      {
        worker_id: "one",
        status: "completed",
        completed_seq: 2,
        metrics: {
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
      },
      {
        worker_id: "two",
        status: "completed",
        completed_seq: 3,
        metrics: {
          primary: { score: 9, latency: 6 },
          auxiliary: { energy: 100 },
        },
      },
      {
        worker_id: "running",
        status: "running",
        completed_seq: null,
        metrics: {
          primary: { score: 100, latency: 1 },
          auxiliary: { later: 99 },
        },
      },
    ],
  } as unknown as Snapshot;
}

describe("display metric axes", () => {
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
      frontier(data.workers, data.research.task.primary).map(
        (w) => w.worker_id,
      ),
    ).toEqual(["one"]);
  });

  it("keeps ranges fixed, adds newly measured axes, and discards future ranges on replay", () => {
    const past = snapshot();
    const original = metricRangesAt(past, metricAxes(past), null);
    const future = structuredClone(past);
    future.as_of_seq = 4;
    future.workers.push({
      ...future.workers[0]!,
      worker_id: "new",
      completed_seq: 4,
      metrics: {
        primary: { score: 100, latency: 1 },
        auxiliary: { energy: 1000, later: 30 },
      },
    });
    const extended = metricRangesAt(future, metricAxes(future), original);
    expect(extended.ranges["auxiliary:energy"]).toEqual([0, 100]);
    expect(extended.ranges["auxiliary:later"]).toEqual([30, 30]);
    expect(metricRangesAt(future, metricAxes(future), extended)).toBe(extended);
    const replay = metricRangesAt(past, metricAxes(past), extended);
    expect(replay.ranges).toEqual(original.ranges);
    expect(replay.ranges).not.toHaveProperty("auxiliary:later");
    const reset = metricRangesAt(future, metricAxes(future), null);
    expect(reset.ranges["auxiliary:energy"]).toEqual([0, 1000]);
  });

  it("does not invent ranges when no accepted data exists", () => {
    const data = snapshot();
    data.workers = [data.workers[2] as Worker];
    expect(metricRangesAt(data, metricAxes(data), null).ranges).toEqual({});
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

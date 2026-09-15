import type { Snapshot, Worker } from "../../src/protocol";
import { validWorkers, type RangeFrame } from "./model";

// Display axes are separate from the objectives used to accept and rank results.
export interface MetricAxis {
  id: string;
  key: string;
  source: "primary" | "auxiliary";
  direction?: "min" | "max";
}

export function metricValue(
  worker: Worker,
  axis: MetricAxis,
): number | undefined {
  const value = worker.metrics?.[axis.source][axis.key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function metricAxes(snapshot: Snapshot): MetricAxis[] {
  const task = snapshot.research.task;
  const accepted = validWorkers(snapshot.workers, task.primary);
  return [
    ...task.primary.map(
      (o): MetricAxis => ({
        id: "primary:" + o.key,
        key: o.key,
        source: "primary",
        direction: o.direction,
      }),
    ),
    ...task.auxiliary
      .map(
        (o): MetricAxis => ({
          id: "auxiliary:" + o.key,
          key: o.key,
          source: "auxiliary",
        }),
      )
      .filter((axis) =>
        accepted.some((w) => metricValue(w, axis) !== undefined),
      ),
  ];
}

export function metricRangesAt(
  snapshot: Snapshot,
  axes: MetricAxis[],
  frozen: RangeFrame | null,
): RangeFrame {
  // Rewinding must discard ranges learned from later results. New numeric
  // observations receive ranges when first available, without rescaling old axes.
  const previous = frozen && snapshot.as_of_seq >= frozen.seq ? frozen : null;
  if (previous && axes.every((axis) => axis.id in previous.ranges))
    return previous;
  const accepted = validWorkers(
    snapshot.workers,
    snapshot.research.task.primary,
  );
  const ranges = { ...previous?.ranges };
  for (const axis of axes) {
    if (axis.id in ranges) continue;
    const values = accepted.flatMap((w) => {
      const value = metricValue(w, axis);
      return value === undefined ? [] : [value];
    });
    // An absent measurement has no range; it is never represented by zero.
    if (values.length)
      ranges[axis.id] = [Math.min(...values), Math.max(...values)];
  }
  return { seq: snapshot.as_of_seq, ranges };
}

// Missing observations break the line instead of connecting across a missing axis.
export function metricPath(
  points: (number[] | undefined)[],
  closed = false,
): string {
  if (closed && points.every((p) => p !== undefined))
    return (
      points.map((p, i) => `${i ? "L" : "M"}${p!.join(",")}`).join(" ") + " Z"
    );
  const path = points.map((p, i) =>
    p ? `${i && points[i - 1] ? "L" : "M"}${p.join(",")}` : "",
  );
  if (closed && points.length > 1 && points[0] && points.at(-1))
    path.push(`M${points.at(-1)!.join(",")} L${points[0].join(",")}`);
  return path.join(" ");
}

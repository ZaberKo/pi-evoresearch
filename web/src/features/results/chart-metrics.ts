import type { Snapshot, Metrics } from "@evo/protocol";
import { normalize, resultPoints, type ResultPoint } from "@/lib/model";
import { timelinePosition } from "@evo/domain/population";

export type ProgressPoint = ResultPoint & { elapsed: number };

export function progressPoints(
  snapshot: Pick<Snapshot, "research" | "workers" | "task" | "timeline">,
): ProgressPoint[] {
  const segments = new Map(
    snapshot.timeline?.map((segment) => [segment.research_id, segment]),
  );
  const owners = new Map(
    snapshot.workers.map((worker) => [worker.worker_id, worker.research_id]),
  );
  return resultPoints(snapshot)
    .map((point) => {
      const segment = point.worker_id
        ? segments.get(owners.get(point.worker_id) ?? "")
        : undefined;
      const start = segment?.started_at ?? snapshot.research.created_at;
      return {
        ...point,
        elapsed:
          point.source === "baseline"
            ? 0
            : (segment?.elapsed_before ?? 0) +
              Math.max(0, point.accepted_at - start),
      };
    })
    .sort((a, b) => a.elapsed - b.elapsed);
}

/** Numeric display ranges captured at one event sequence. */
export interface RangeFrame {
  seq: number;
  ranges: Record<string, [number, number]>;
}

// Display axes are separate from the objectives used to accept and rank results.
export interface MetricAxis {
  id: string;
  key: string;
  source: "primary" | "auxiliary";
  direction?: "min" | "max";
}

export function metricLabel(axis: MetricAxis): string {
  return (
    axis.key +
    (axis.direction === "min" ? " ↓" : axis.direction === "max" ? " ↑" : "")
  );
}

export function metricValue(
  worker: { result: Metrics | null },
  axis: MetricAxis,
): number | undefined {
  const value = worker.result?.[axis.source][axis.key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function metricAxes(
  snapshot: Pick<Snapshot, "research" | "workers" | "task">,
): MetricAxis[] {
  const task = snapshot.task;
  const accepted = resultPoints(snapshot);
  return [
    ...task.primary.map((o): MetricAxis => ({
      id: "primary:" + o.key,
      key: o.key,
      source: "primary",
      direction: o.direction,
    })),
    ...task.auxiliary
      .map((o): MetricAxis => ({
        id: "auxiliary:" + o.key,
        key: o.key,
        source: "auxiliary",
        direction: o.direction,
      }))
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
  const seq = timelinePosition(snapshot);
  const previous = frozen && seq >= frozen.seq ? frozen : null;
  if (previous && axes.every((axis) => axis.id in previous.ranges))
    return previous;
  const accepted = resultPoints(snapshot);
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
  return { seq, ranges };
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

/** Symmetric distance from baseline, anchored to the second of four rings.
 * Half-sized arithmetic keeps differences of opposite finite extremes finite.
 * Observed deviations use 40% radius, leaving room on both sides of baseline.
 */
export function radarFraction(
  value: number,
  baseline: number | undefined,
  range: [number, number],
  direction: "min" | "max" = "max",
): number {
  if (baseline === undefined) return normalize(value, range, direction);
  if (value === baseline) return 0.5;
  const scale = Math.max(
    Math.abs(range[0] / 2 - baseline / 2),
    Math.abs(range[1] / 2 - baseline / 2),
    Math.abs(baseline / 2) * 0.1,
    Number.MIN_VALUE,
  );
  return (
    0.5 +
    (direction === "min" ? -1 : 1) * 0.4 * ((value / 2 - baseline / 2) / scale)
  );
}

/** This is a display-only frontier, never the Research's primary-objective PF. */
export function displayFrontier(
  points: ResultPoint[],
  axes: MetricAxis[],
): ResultPoint[] {
  if (!axes.length || axes.some((axis) => !axis.direction)) return [];
  const measured = points.filter((p) =>
    axes.every((a) => metricValue(p, a) !== undefined),
  );
  return measured.filter(
    (candidate) =>
      !measured.some((other) => {
        let better = false;
        for (const axis of axes) {
          const a = metricValue(other, axis)!,
            b = metricValue(candidate, axis)!;
          if (axis.direction === "min" ? a > b : a < b) return false;
          if (a !== b) better = true;
        }
        return better;
      }),
  );
}

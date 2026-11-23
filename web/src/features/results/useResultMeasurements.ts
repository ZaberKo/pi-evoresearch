import { useMemo, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { metricAxes, metricValue, progressPoints } from "./chart-metrics";

/** A history frame may change usage, messages or in-flight Workers without changing any chart data. */
export function useResultMeasurements(
  snapshot: Snapshot,
  selected: ReadonlySet<string>,
) {
  const { research, workers, task, timeline } = snapshot;
  const points = useMemo(
    () => progressPoints({ research, workers, task, timeline }),
    [research, workers, task, timeline],
  );
  const read = () => {
    return {
      input: points,
      selected,
      points,
      axes: metricAxes(snapshot, { points, keep: selected }),
    };
  };
  const [cached, setCached] = useState(read);
  if (cached.input === points && cached.selected === selected) return cached;
  const next = read();
  const sameAxes =
    next.axes.length === cached.axes.length &&
    next.axes.every(
      (axis, i) =>
        axis.id === cached.axes[i]?.id &&
        axis.direction === cached.axes[i]?.direction,
    );
  if (sameAxes) {
    next.axes = cached.axes;
    if (
      next.points.length === cached.points.length &&
      next.points.every((point, i) => {
        const before = cached.points[i]!;
        return (
          point.id === before.id &&
          point.commit === before.commit &&
          point.elapsed === before.elapsed &&
          point.accepted_at === before.accepted_at &&
          next.axes.every(
            (axis) => metricValue(point, axis) === metricValue(before, axis),
          )
        );
      })
    )
      next.points = cached.points;
  }
  setCached(next);
  return next;
}

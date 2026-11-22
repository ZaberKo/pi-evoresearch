import { memo, useMemo } from "react";
import { compactNumber, duration } from "@/lib/model";
import {
  metricValue,
  type MetricAxis,
  type ProgressPoint,
} from "./chart-metrics";
import { pointRange, ResultPlot, type ChartPoint } from "./ResultPlot";
import { paddedRange } from "./plot-viewport";

export type ProgressAxis = "elapsed" | "count";

/** Measured values over time, with a step at each improvement. */
export const ProgressChart = memo(function ProgressChart({
  objective: o,
  points,
  axis,
  onInteract,
  onExport,
}: {
  objective: MetricAxis;
  points: ProgressPoint[];
  axis: ProgressAxis;
  onInteract: () => void;
  onExport: (ids: ReadonlySet<string>) => void;
}) {
  const { samples, best } = useMemo(() => {
    const samples: ChartPoint[] = [];
    const best: ChartPoint[] = [];
    points.forEach((point, index) => {
      const y = metricValue(point, o);
      if (y === undefined) return;
      const sample = {
        id: point.id,
        label: point.id + " " + o.key + " " + y,
        x: axis === "count" ? index : point.elapsed,
        y,
      };
      samples.push(sample);
      const previous = best.at(-1);
      if (
        !previous ||
        (o.direction === "min" ? y < previous.y : y > previous.y)
      ) {
        best.push(sample);
      }
    });
    const last = samples.at(-1);
    if (last && best.at(-1) !== last) best.push({ ...last, y: best.at(-1)!.y });
    return { samples, best };
  }, [points, o, axis]);
  const count = Math.max(0, points.length - 1);
  const maxX = Math.max(
    1,
    axis === "count" ? count : (points.at(-1)?.elapsed ?? 0),
  );

  return (
    <ResultPlot
      key={axis}
      label={
        o.key +
        (o.direction
          ? " measured results and historical best"
          : " measured results")
      }
      className={`progress-chart series-${o.source}`}
      points={samples}
      fit={{ x: [0, maxX], y: paddedRange(pointRange(samples, "y"), 0.12) }}
      line={
        o.direction
          ? { kind: "step", points: best }
          : { kind: "progress", points: samples }
      }
      progress
      formatX={(x, span, end) => {
        if (x === 0) return "0";
        if (axis === "count")
          return (
            (count === 0 && x === maxX ? "0" : compactNumber(x)) +
            (end ? " measured workers" : "")
          );
        if (Math.abs(x) < 1000 || span < 120_000)
          return compactNumber(x / 1000, 10) + "s";
        return (x < 0 ? "−" : "") + duration(Math.abs(x));
      }}
      onInteract={onInteract}
      onExport={onExport}
    />
  );
});

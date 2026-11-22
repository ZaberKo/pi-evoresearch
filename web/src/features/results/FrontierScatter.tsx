import { memo, useMemo } from "react";
import type { ResultPoint } from "@/lib/model";
import { metricLabel, metricValue, type MetricAxis } from "./chart-metrics";
import { pointRange, ResultPlot, type ChartPoint } from "./ResultPlot";
import { paddedRange } from "./plot-viewport";

/** Projection of measured points with the selected frontier highlighted. */
export const FrontierScatter = memo(function FrontierScatter({
  points,
  axes,
  frontierIds,
  onInteract,
  onExport,
}: {
  points: ResultPoint[];
  axes: MetricAxis[];
  frontierIds: ReadonlySet<string>;
  onInteract: () => void;
  onExport: (ids: ReadonlySet<string>) => void;
}) {
  const [x, y] = axes;
  const measured = useMemo(() => {
    const samples: ChartPoint[] = [];
    const frontier: ChartPoint[] = [];
    for (const point of points) {
      const a = metricValue(point, x!);
      const b = y ? metricValue(point, y) : 0;
      if (a === undefined || b === undefined) continue;
      const onFrontier = frontierIds.has(point.id);
      (onFrontier ? frontier : samples).push({
        id: point.id,
        label: point.id,
        x: a,
        y: b,
        className: onFrontier ? "frontier-point" : "dominated-point",
      });
    }
    return samples.concat(frontier);
  }, [points, x, y, frontierIds]);
  const projection = useMemo(
    () =>
      measured
        .filter((point) => frontierIds.has(point.id))
        .sort((a, b) => a.x - b.x || a.y - b.y),
    [measured, frontierIds],
  );
  const label = (axis: MetricAxis) => (
    <tspan className={`metric-label metric-${axis.source}`}>
      {metricLabel(axis)}
    </tspan>
  );

  return (
    <>
      {(!y || projection.length < frontierIds.size) && (
        <p className="muted chart-note">
          {!y && "One selected metric is shown on a single axis. "}
          {projection.length < frontierIds.size &&
            "Frontier results with missing plot values appear in the list."}
        </p>
      )}
      <ResultPlot
        key={JSON.stringify(axes.map((axis) => axis.id))}
        points={measured}
        label={x!.key + (y ? " versus " + y.key : " measured results")}
        fit={{
          x: paddedRange(pointRange(measured, "x"), 0.08),
          y: y && paddedRange(pointRange(measured, "y"), 0.08),
        }}
        xLabel={label(x!)}
        yLabel={y && label(y)}
        line={
          x?.direction && y?.direction && projection.length > 1
            ? { points: projection, kind: "frontier" }
            : undefined
        }
        onInteract={onInteract}
        onExport={onExport}
      />
    </>
  );
});

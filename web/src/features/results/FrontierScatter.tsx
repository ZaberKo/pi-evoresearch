import clsx from "clsx";
import { memo, useMemo } from "react";
import type { ResultPoint } from "@/lib/model";
import { metricLabel, metricValue, type MetricAxis } from "./chart-metrics";
import { pointRange, ResultPlot, type ChartPoint } from "./ResultPlot";
import { paddedRange } from "./plot-viewport";

/** Plot the selected metrics and highlight their shared Research Frontier. */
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
  const { measured, baseline, missingFrontierValues, linePoints } =
    useMemo(() => {
      const samples: ChartPoint[] = [];
      const frontier: ChartPoint[] = [];
      let baseline: ChartPoint | undefined;
      for (const point of points) {
        const a = metricValue(point, x!);
        const b = y ? metricValue(point, y) : 0;
        if (a === undefined || b === undefined) continue;
        const onFrontier = frontierIds.has(point.id);
        const mark = {
          id: point.id,
          label: point.id,
          x: a,
          y: b,
          className: clsx(
            onFrontier ? "frontier-point" : "dominated-point",
            point.source === "baseline" && "baseline-point",
          ),
        };
        if (point.source === "baseline") baseline = mark;
        (onFrontier ? frontier : samples).push(mark);
      }
      // Draw the frontier, then the baseline, over the other results.
      const measured = samples.concat(frontier).filter((p) => p !== baseline);
      if (baseline) measured.push(baseline);
      return {
        measured,
        baseline,
        missingFrontierValues: frontier.length < frontierIds.size,
        linePoints:
          x?.direction && y?.direction
            ? [...frontier]
                .sort((a, b) => a.x - b.x)
                .filter(
                  (point, index, sorted) => point.x !== sorted[index - 1]?.x,
                )
            : [],
      };
    }, [points, x, y, frontierIds]);
  const label = (axis: MetricAxis) => (
    <tspan className={`metric-label metric-${axis.source}`}>
      {metricLabel(axis)}
    </tspan>
  );

  return (
    <>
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
          linePoints.length > 1
            ? { points: linePoints, kind: "frontier" }
            : undefined
        }
        onInteract={onInteract}
        onExport={onExport}
      />
      {(frontierIds.size > 0 || baseline) && (
        <p className="muted chart-note">
          {frontierIds.size > 0 &&
            (linePoints.length > 1
              ? "Green points and the dashed line show the Research Frontier. "
              : "Green points belong to the Research Frontier. ")}
          {baseline && "The rose point is the baseline."}
          {missingFrontierValues &&
            " Frontier results with missing plot values appear in the list."}
        </p>
      )}
    </>
  );
});

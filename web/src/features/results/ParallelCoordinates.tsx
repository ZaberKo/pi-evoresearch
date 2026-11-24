import clsx from "clsx";
import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import type { Snapshot } from "@evo/protocol";
import { normalize, type ResultPoint } from "@/lib/model";
import { Switch } from "@/components/ui";
import { useTheme } from "@/theme/theme";
import {
  axisLabelBudget,
  formatAxisNumber,
  plotFraction,
  resultChartHeight,
} from "./chart-common";
import {
  metricLabel,
  metricPath,
  metricRangesAt,
  metricValue,
  type MetricAxis,
  type RangeFrame,
} from "./chart-metrics";
import { parallelColorIndices, parallelPalette } from "./parallel-colors";
import { PlotToolbar, usePlotInteraction } from "./plot-interaction";
import { rangeValue, type PlotViewport } from "./plot-viewport";
import { useChartWidth } from "./useChartWidth";
import "./metric-chart.css";

const label = "Pareto frontier parallel coordinates";
type Coordinate = { x: number; y: number; outside: boolean };
type Series = {
  id: string;
  coordinates: (Coordinate | undefined)[];
  /** Palette index; the baseline uses its reserved color instead. */
  color: number | "baseline";
};

function intersectsBox(
  { coordinates }: Series,
  { x, y = [0, 1] }: PlotViewport,
) {
  for (let i = 0; i < coordinates.length; i++) {
    const end = coordinates[i];
    if (!end) continue;
    if (end.x >= x[0] && end.x <= x[1] && end.y >= y[0] && end.y <= y[1])
      return true;
    const start = coordinates[i - 1];
    if (!start || start.x > x[1] || end.x < x[0]) continue;
    // Axes are one unit apart. Test the part of the line between the
    // rectangle's left and right edges, including lines crossing the box.
    const low = rangeValue([start.y, end.y], Math.max(x[0], start.x) - start.x);
    const high = rangeValue([start.y, end.y], Math.min(x[1], end.x) - start.x);
    if (Math.min(low, high) <= y[1] && Math.max(low, high) >= y[0]) return true;
  }
  return false;
}

export const ParallelCoordinates = memo(function ParallelCoordinates({
  snapshot,
  axes,
  points,
  measured,
  empty,
  showBaseline,
  onShowBaseline,
  onInteract,
  onExport,
}: {
  snapshot: Snapshot;
  axes: MetricAxis[];
  points: ResultPoint[];
  measured: ResultPoint[];
  empty: string;
  showBaseline: boolean;
  onShowBaseline: (show: boolean) => void;
  onInteract: () => void;
  onExport: (ids: ReadonlySet<string>) => void;
}) {
  const [theme] = useTheme();
  const colors = parallelPalette[theme];
  const { element, ref, width: containerWidth } = useChartWidth();
  const width = Math.max(containerWidth, axes.length * 120);
  const height = resultChartHeight(containerWidth);
  const bounds = { left: 68, right: width - 68, top: 54, bottom: height - 42 };
  const { left, right, top, bottom } = bounds;
  const clip = useId();
  const [frozen, setFrozen] = useState<RangeFrame | null>(null);
  const [zoomRanges, setZoomRanges] = useState<RangeFrame["ranges"] | null>(
    null,
  );
  const frame = useMemo(
    () => metricRangesAt(snapshot, axes, frozen, measured),
    [snapshot, axes, frozen, measured],
  );
  const ranges = zoomRanges ?? frame.ranges;
  const baseline = measured.find((point) => point.source === "baseline");
  const series = useMemo<Series[]>(() => {
    const candidates = points.filter((point) => point.source !== "baseline");
    const indices = parallelColorIndices(candidates.length);
    const drawn: (ResultPoint & { color: Series["color"] })[] = candidates.map(
      (point, index) => ({ ...point, color: indices[index]! }),
    );
    // Draw the baseline last so it stays on top of the frontier lines.
    if (
      showBaseline &&
      baseline &&
      axes.some((axis) => metricValue(baseline, axis) !== undefined)
    )
      drawn.push({ ...baseline, color: "baseline" });
    return drawn.map((point) => ({
      id: point.id,
      color: point.color,
      coordinates: axes.map((axis, x) => {
        const value = metricValue(point, axis);
        const range = ranges[axis.id];
        if (value === undefined || !range) return undefined;
        const fraction = normalize(value, range, axis.direction ?? "max");
        return {
          x,
          y: Math.max(0, Math.min(1, fraction)),
          outside: fraction < 0 || fraction > 1,
        };
      }),
    }));
  }, [axes, points, ranges, baseline, showBaseline]);
  const plot = usePlotInteraction(
    element,
    bounds,
    { x: [0, axes.length - 1], y: [0, 1] },
    series,
    (box) =>
      series
        .filter((entry) => intersectsBox(entry, box))
        .map((entry) => entry.id),
    onInteract,
  );
  useLayoutEffect(() => {
    if (frame !== frozen) setFrozen(frame);
    // Keep the displayed raw metric ranges as well as the viewport on replay.
    // Otherwise the same fractional zoom would refer to different values.
    if (plot.zoomed && !zoomRanges) setZoomRanges(frame.ranges);
  }, [frame, frozen, plot.zoomed, zoomRanges]);

  const { mode, view, selected, zoomed } = plot;
  const vertical = view.y!;
  const visible = useMemo(
    () =>
      zoomed ? series.filter((entry) => intersectsBox(entry, view)) : series,
    [series, view, zoomed],
  );
  const px = (value: number) =>
    left + plotFraction(value, view.x) * (right - left);
  const py = (value: number) =>
    bottom - plotFraction(value, vertical) * (bottom - top);
  const missing = series.some(({ coordinates }) =>
    coordinates.includes(undefined),
  );
  const outside = series.some(({ coordinates }) =>
    coordinates.some((point) => point?.outside),
  );

  return (
    <div
      ref={ref}
      className="metric-chart"
      aria-label="Frontier coordinates"
      data-result-plot=""
    >
      <PlotToolbar
        label={label}
        hasControls={series.length > 0 || zoomed}
        mode={mode}
        setMode={plot.setMode}
        canReset={zoomed || outside}
        reset={() => {
          setFrozen(metricRangesAt(snapshot, axes, null, measured));
          setZoomRanges(null);
          plot.reset();
        }}
        hasSelection={plot.hasSelection}
        selected={selected}
        onExport={onExport}
        clear={plot.clear}
      >
        {baseline && (
          <Switch checked={showBaseline} onChange={onShowBaseline}>
            <i className="parallel-baseline-key" aria-hidden />
            Baseline
          </Switch>
        )}
      </PlotToolbar>
      {series.length || zoomed ? (
        <div className="wide-chart">
          <svg
            className="parallel-plot"
            viewBox={`0 0 ${width} ${height}`}
            style={{ width, maxWidth: "none" }}
            role="img"
            aria-label={label}
          >
            <defs>
              <clipPath id={clip}>
                <rect
                  x={left - 4}
                  y={top - 4}
                  width={right - left + 8}
                  height={bottom - top + 8}
                />
              </clipPath>
            </defs>
            {axes.map((axis, i) => {
              if (i < view.x[0] || i > view.x[1]) return null;
              const x = px(i);
              const range = ranges[axis.id];
              return (
                <g
                  key={axis.id}
                  className={`metric-axis metric-${axis.source}`}
                >
                  <line
                    className="gridline"
                    x1={x}
                    x2={x}
                    y1={top}
                    y2={bottom}
                  />
                  <text className="axis-label" textAnchor="middle" x={x} y={18}>
                    {axis.source === "auxiliary" ? "Aux · " : ""}
                    {metricLabel(axis)}
                    <title>{axis.key}</title>
                  </text>
                  {range &&
                    vertical.map((tick, index) => {
                      const value = rangeValue(
                        range,
                        axis.direction === "min" ? 1 - tick : tick,
                      );
                      return (
                        <text
                          key={index}
                          className="axis-label"
                          textAnchor="middle"
                          x={x}
                          y={index ? top - 9 : bottom + 20}
                        >
                          {formatAxisNumber(
                            value,
                            axisLabelBudget(left * 2 - 8),
                          )}
                          <title>{String(value)}</title>
                        </text>
                      );
                    })}
                </g>
              );
            })}
            <g {...plot.surface}>
              <rect
                className="result-plot-surface"
                x={left}
                y={top}
                width={right - left}
                height={bottom - top}
                fill="transparent"
              />
              <g clipPath={`url(#${clip})`}>
                {visible.map(({ id, coordinates, color }) => {
                  const positions = coordinates.map(
                    (point) => point && [px(point.x), py(point.y)],
                  );
                  const path = metricPath(positions);
                  return (
                    <g
                      key={id}
                      className={clsx(
                        "parallel-candidate",
                        color === "baseline" && "parallel-baseline",
                        selected.has(id) && "parallel-selected",
                      )}
                      style={
                        color === "baseline"
                          ? undefined
                          : ({ "--series": colors[color] } as CSSProperties)
                      }
                      data-candidate-id={id}
                      data-preview-at-pointer
                      tabIndex={0}
                      role="button"
                      aria-label={color === "baseline" ? "Baseline" : id}
                      aria-pressed={
                        mode === "select" ? selected.has(id) : undefined
                      }
                    >
                      <path className="series-line" d={path} />
                      <path className="series-hit" d={path} />
                      {positions.map(
                        (point, i) =>
                          point && (
                            <circle
                              key={axes[i]!.id}
                              cx={point[0]}
                              cy={point[1]}
                              r={coordinates[i]!.outside ? 5 : 3}
                              className={clsx(
                                "series-point",
                                coordinates[i]!.outside && "out-of-range",
                              )}
                            />
                          ),
                      )}
                    </g>
                  );
                })}
              </g>
              <rect
                ref={plot.boxRef}
                className="result-plot-box"
                visibility="hidden"
                aria-hidden
              />
            </g>
            {zoomed && !visible.length && (
              <text
                className="axis-label result-plot-empty"
                x={(left + right) / 2}
                y={(top + bottom) / 2}
                textAnchor="middle"
              >
                No results in this view
              </text>
            )}
          </svg>
        </div>
      ) : (
        <p className="muted">{empty}</p>
      )}
      {series.length > 0 && (
        <p className="muted chart-note">
          Higher is better on ranked axes. Amber dots are off the current scale.
          {series.at(-1)?.color === "baseline" &&
            " The dashed rose line is the baseline."}
          {axes.some((axis) => !axis.direction) &&
            " Axes without a direction put larger values on top."}
          {missing && " Gaps mark missing values."}
        </p>
      )}
    </div>
  );
});

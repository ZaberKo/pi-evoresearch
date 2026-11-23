import clsx from "clsx";
import { useId, useMemo } from "react";
import { PlotToolbar, usePlotInteraction } from "./plot-interaction";
import {
  axisLabelBudget,
  chartFrame,
  ChartEmpty,
  formatAxisNumber,
  plotFraction,
  resultChartHeight,
} from "./chart-common";
import { rangeValue, type PlotViewport, type Range } from "./plot-viewport";
import { useChartWidth } from "./useChartWidth";

export type ChartPoint = {
  id: string;
  x: number;
  y: number;
  label: string;
  className?: string;
};
type ChartLine = {
  points: Pick<ChartPoint, "x" | "y">[];
  kind: "step" | "progress" | "frontier";
};
const ticks = [0, 0.5, 1];
const endpoints = [0, 1];
const between = (value: number, [min, max]: Range) =>
  value >= min && value <= max;
const markCell = 4;

function positionedMarks(
  points: ChartPoint[],
  px: (value: number) => number,
  py: (value: number) => number,
  selected: ReadonlySet<string>,
) {
  const dense = points.length > 2_000;
  // Group coincident values at every scale. Dense plots also group points
  // within the same screen-space cell.
  const cells = new Map<
    string,
    { point: ChartPoint; x: number; y: number; index: number; group?: string[] }
  >();
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    const x = px(point.x);
    const y = py(point.y);
    const cell = dense
      ? `${Math.floor(x / markCell)},${Math.floor(y / markCell)}`
      : `${point.x},${point.y}`;
    const previous = cells.get(cell);
    if (!previous) {
      cells.set(cell, { point, x, y, index });
      continue;
    }
    const group = (previous.group ??= [previous.point.id]);
    group.push(point.id);
    // The scatter supplies frontier points last. Selected points take priority.
    if (selected.has(point.id) || !selected.has(previous.point.id))
      cells.set(cell, { point, x, y, index, group });
  }
  return [...cells.values()].sort((a, b) => a.index - b.index);
}

export function pointRange(points: ChartPoint[], axis: "x" | "y"): Range {
  let low = Infinity;
  let high = -Infinity;
  for (const p of points) {
    low = Math.min(low, p[axis]);
    high = Math.max(high, p[axis]);
  }
  return points.length ? [low, high] : [0, 1];
}

export function ResultPlot({
  label,
  points,
  fit,
  line,
  className,
  progress,
  xLabel,
  yLabel,
  formatX = (value, _span, _end, budget) => formatAxisNumber(value, budget),
  onInteract,
  onExport,
}: {
  label: string;
  points: ChartPoint[];
  fit: PlotViewport;
  line?: ChartLine;
  className?: string;
  progress?: boolean;
  xLabel?: React.ReactNode;
  yLabel?: React.ReactNode;
  formatX?: (
    value: number,
    span: number,
    end: boolean,
    budget: number,
  ) => string;
  onInteract: () => void;
  onExport: (ids: ReadonlySet<string>) => void;
}) {
  const { element, ref, width } = useChartWidth();
  const height = xLabel ? resultChartHeight(width) : chartFrame.height;
  const frameHeight = height - (xLabel ? chartFrame.xLabelHeight : 0);
  const bounds = {
    left: chartFrame.left,
    right: width - chartFrame.right,
    top: chartFrame.top,
    bottom: frameHeight - chartFrame.bottom,
  };
  const { left, right, top, bottom } = bounds;
  const xTicks = progress || right - left < 220 ? endpoints : ticks;
  const xBudget = axisLabelBudget(
    (right - left - 8 * (xTicks.length - 1)) / xTicks.length,
  );
  const yBudget = axisLabelBudget(left - 9 - 4);
  const clip = useId();
  const plot = usePlotInteraction(
    element,
    bounds,
    fit,
    points,
    (box) =>
      points
        .filter((p) => between(p.x, box.x) && (!box.y || between(p.y, box.y)))
        .map((p) => p.id),
    onInteract,
  );
  const { boxRef, view, mode, zoomed, selected } = plot;
  const visible = useMemo(
    () =>
      zoomed && view.y
        ? points.filter((p) => between(p.x, view.x) && between(p.y, view.y!))
        : zoomed
          ? points.filter((p) => between(p.x, view.x))
          : points,
    [points, view, zoomed],
  );
  const pointRadius = Math.min(
    5,
    Math.max(
      2.25,
      Math.sqrt(
        ((right - left) * (bottom - top)) / Math.max(1, visible.length),
      ) / 4,
    ),
  );
  const px = (x: number) => left + plotFraction(x, view.x) * (right - left);
  const py = (y: number) =>
    view.y
      ? bottom - plotFraction(y, view.y) * (bottom - top)
      : (top + bottom) / 2;
  const marks = positionedMarks(visible, px, py, selected);
  let path = "";
  let area: string | undefined;
  if (line?.points.length) {
    const [minX, maxX] = view.x;
    const data = line.points;
    // Keep a point just outside each edge so lines still enter and leave the window.
    const start = data.findIndex((point) => point.x >= minX);
    if (start !== -1 && data[0]!.x <= maxX) {
      const first = Math.max(0, start - 1);
      const origin = px(data[first]!.x);
      let end = origin;
      path = `M${origin},${py(data[first]!.y)}`;
      for (let i = first + 1; i < data.length; i++) {
        const { x, y } = data[i]!;
        end = px(x);
        path += line.kind === "step" ? `H${end}V${py(y)}` : `L${end},${py(y)}`;
        if (x > maxX) break;
      }
      if (line.kind === "step" && origin !== end) {
        area = `${path}V${bottom}H${origin}Z`;
      }
    }
  }

  return (
    <div className={className} ref={ref} data-result-plot="">
      <PlotToolbar
        label={label}
        hasControls={points.length > 0 || zoomed}
        mode={mode}
        setMode={plot.setMode}
        canReset={zoomed}
        reset={plot.reset}
        hasSelection={plot.hasSelection}
        selected={selected}
        onExport={onExport}
        clear={plot.clear}
      />
      {points.length || zoomed ? (
        <svg
          className={clsx(
            "plot",
            xLabel && "frontier-plot",
            pointRadius < 4 && "result-plot-dense",
          )}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={label}
        >
          <defs>
            <clipPath id={clip}>
              <rect
                x={left}
                y={top}
                width={right - left}
                height={bottom - top}
              />
            </clipPath>
          </defs>
          {view.y &&
            ticks.map((t) => {
              const y = rangeValue(view.y!, t);
              const sy = bottom - (bottom - top) * t;
              return (
                <g className={progress ? undefined : "frontier-tick"} key={t}>
                  {progress && (
                    <line
                      className="gridline"
                      x1={left}
                      x2={right}
                      y1={sy}
                      y2={sy}
                    />
                  )}
                  <text
                    className="axis-label"
                    x={left - 9}
                    y={sy + 4}
                    textAnchor="end"
                  >
                    {formatAxisNumber(y, yBudget)}
                    <title>{String(y)}</title>
                  </text>
                </g>
              );
            })}
          {!progress && (
            <>
              <line
                className="gridline"
                x1={left}
                x2={right}
                y1={bottom}
                y2={bottom}
              />
              {view.y && (
                <line
                  className="gridline"
                  x1={left}
                  x2={left}
                  y1={top}
                  y2={bottom}
                />
              )}
            </>
          )}
          {xTicks.map((t) => {
            const x = rangeValue(view.x, t);
            const sx = left + (right - left) * t;
            return (
              <g className={progress ? undefined : "frontier-tick"} key={t}>
                {!progress && (
                  <line
                    className="gridline"
                    x1={sx}
                    x2={sx}
                    y1={bottom}
                    y2={bottom + 5}
                  />
                )}
                <text
                  className="axis-label"
                  x={sx}
                  y={bottom + (progress ? 30 : 20)}
                  textAnchor={t === 0 ? "start" : t === 1 ? "end" : "middle"}
                >
                  {formatX(x, view.x[1] - view.x[0], t === 1, xBudget)}
                  <title>{String(x)}</title>
                </text>
              </g>
            );
          })}
          {xLabel && (
            <text
              className="axis-label"
              x={width / 2}
              y={frameHeight + 8}
              textAnchor="middle"
            >
              {xLabel}
            </text>
          )}
          {yLabel && (
            <text className="axis-label" x={left} y={14}>
              {yLabel}
            </text>
          )}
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
              {area && <path className="progress-area" d={area} />}
              {path && (
                <path
                  className={
                    line?.kind === "frontier"
                      ? "frontier-curve"
                      : "progress-line"
                  }
                  d={path}
                />
              )}
            </g>
            {marks.map(({ point, x, y, group }) => (
              <circle
                key={point.id}
                data-candidate-id={point.id}
                data-candidate-group={group && JSON.stringify(group)}
                className={clsx(
                  "data-point",
                  point.className,
                  selected.has(point.id) && "result-point-selected",
                )}
                tabIndex={0}
                role="button"
                aria-label={
                  group
                    ? `${point.label}, ${group.length} results here`
                    : point.label
                }
                aria-pressed={
                  mode === "select" ? selected.has(point.id) : undefined
                }
                cx={x}
                cy={y}
                r={pointRadius}
              />
            ))}
            <rect
              ref={boxRef}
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
              No points in this view
            </text>
          )}
        </svg>
      ) : (
        <ChartEmpty />
      )}
    </div>
  );
}

import clsx from "clsx";
import {
  Download,
  RotateCcw,
  Scan,
  SquareDashedMousePointer,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import { Button, IconButton, SegmentedControl } from "@/components/ui";
import { compactNumber, normalize } from "@/lib/model";
import { chartFrame, ChartEmpty } from "./chart-common";
import {
  rangeValue,
  usePlotViewport,
  type PlotViewport,
  type Range,
} from "./plot-viewport";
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
const between = (value: number, [min, max]: Range) =>
  value >= min && value <= max;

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
  formatX = (value) => compactNumber(value),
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
  formatX?: (value: number, span: number, end: boolean) => string;
  onInteract: () => void;
  onExport: (ids: ReadonlySet<string>) => void;
}) {
  const { ref, width } = useChartWidth();
  const height =
    xLabel && fit.y
      ? Math.round(Math.max(chartFrame.height, Math.min(450, width * 0.46)))
      : chartFrame.height;
  const bounds = {
    left: chartFrame.left,
    right: width - chartFrame.right,
    top: chartFrame.top,
    bottom: height - chartFrame.bottom,
  };
  const { left, right, top, bottom } = bounds;
  const clip = useId();
  const [selection, setSelection] = useState<ReadonlySet<string> | null>(null);
  function selectPoint(target: EventTarget, additive: boolean) {
    const id =
      target instanceof Element
        ? target.getAttribute("data-candidate-id")
        : null;
    if (!id) return false;
    if (additive) {
      setSelection((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      });
    } else {
      setSelection(new Set([id]));
    }
    onInteract();
    return true;
  }
  const {
    boxRef,
    boxHandlers,
    cancelBox,
    surfaceRef,
    view,
    mode,
    zoomed,
    setMode,
    reset,
  } = usePlotViewport(
    bounds,
    fit,
    points.length > 0,
    (box) => {
      setSelection(
        new Set(
          points
            .filter(
              (p) => between(p.x, box.x) && (!box.y || between(p.y, box.y)),
            )
            .map((p) => p.id),
        ),
      );
    },
    (target) => selectPoint(target, true),
    onInteract,
  );
  const selected = useMemo(
    () =>
      selection &&
      new Set(points.filter((p) => selection.has(p.id)).map((p) => p.id)),
    [points, selection],
  );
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
  // Clipping handles segments crossing the zoom window. Bound the off-screen coordinates
  // so extreme observations cannot produce invalid SVG paths.
  const fraction = (value: number, range: Range) =>
    Math.max(-10_000, Math.min(10_000, normalize(value, range, "max")));
  const px = (x: number) => left + fraction(x, view.x) * (right - left);
  const py = (y: number) =>
    view.y ? bottom - fraction(y, view.y) * (bottom - top) : (top + bottom) / 2;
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
    <div
      className={className}
      ref={ref}
      onKeyDown={(event) => {
        if (event.key === "Escape") cancelBox();
      }}
    >
      {(points.length > 0 || zoomed) && (
        <div
          className="result-plot-tools"
          role="group"
          aria-label={`${label} controls`}
        >
          <SegmentedControl
            label="Plot tool"
            value={mode}
            onChange={setMode}
            options={[
              { value: "zoom", label: "Box zoom", icon: Scan },
              {
                value: "select",
                label: "Select points",
                icon: SquareDashedMousePointer,
              },
            ]}
          />
          <IconButton
            variant="default"
            size="sm"
            icon={RotateCcw}
            label="Reset zoom"
            onClick={reset}
            disabled={!zoomed}
          />
        </div>
      )}
      {points.length || zoomed ? (
        <svg
          className={clsx(
            "plot",
            xLabel && "frontier-plot",
            pointRadius < 4 && "result-plot-dense",
          )}
          viewBox={`0 0 ${width} ${height + (xLabel ? 15 : 0)}`}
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
                    {compactNumber(y)}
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
          {(progress ? [0, 1] : ticks).map((t) => {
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
                  textAnchor={progress ? (t === 0 ? "start" : "end") : "middle"}
                >
                  {formatX(x, view.x[1] - view.x[0], t === 1)}
                  <title>{String(x)}</title>
                </text>
              </g>
            );
          })}
          {xLabel && (
            <text
              className="axis-label"
              x={width / 2}
              y={height + 8}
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
          <g
            ref={surfaceRef}
            {...boxHandlers}
            onClick={(event) => {
              // The captured Shift gesture handles its own release.
              if (mode === "select" && !event.shiftKey)
                selectPoint(event.target, false);
            }}
            onKeyDown={(event) => {
              if (
                mode === "select" &&
                (event.key === "Enter" || event.key === " ") &&
                selectPoint(event.target, event.shiftKey)
              ) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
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
            {visible.map((point) => (
              <circle
                key={point.id}
                data-candidate-id={point.id}
                className={clsx(
                  "data-point",
                  point.className,
                  selected?.has(point.id) && "result-point-selected",
                )}
                tabIndex={0}
                role="button"
                aria-label={point.label}
                aria-pressed={
                  mode === "select"
                    ? Boolean(selected?.has(point.id))
                    : undefined
                }
                cx={px(point.x)}
                cy={py(point.y)}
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
      {selected && (
        <div className="result-plot-selection">
          <span role="status">{selected.size.toLocaleString()} selected</span>
          <Button
            variant="ghost"
            size="sm"
            icon={Download}
            disabled={!selected.size}
            onClick={() => onExport(selected)}
          >
            Export selected CSV
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelection(null)}>
            Clear selection
          </Button>
        </div>
      )}
    </div>
  );
}

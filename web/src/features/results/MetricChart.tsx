import clsx from "clsx";
import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { Button } from "@/components/ui";
import { display, type ResultPoint } from "@/lib/model";
import "./metric-chart.css";
import {
  metricPath,
  metricRangesAt,
  metricValue,
  metricLabel,
  radarFraction,
  type MetricAxis,
  type RangeFrame,
} from "./chart-metrics";

export function MetricChart({
  snapshot,
  axes,
  visibleAxes: visible,
  measured,
  point,
}: {
  snapshot: Snapshot;
  axes: MetricAxis[];
  visibleAxes: MetricAxis[];
  measured: ResultPoint[];
  point?: ResultPoint;
}) {
  const [frozen, setFrozen] = useState<RangeFrame | null>(null);
  const frame = useMemo(
    () => metricRangesAt(snapshot, axes, frozen, measured),
    [snapshot, axes, frozen, measured],
  );
  useEffect(() => {
    if (frame !== frozen) setFrozen(frame);
  }, [frame, frozen]);
  const missing =
    point && visible.some((axis) => metricValue(point, axis) === undefined);
  const resetRanges = () =>
    setFrozen(metricRangesAt(snapshot, axes, null, measured));
  return (
    <div className="metric-chart" aria-label="Worker radar">
      <p className="muted chart-note">
        Axes follow the declared min/max direction, with preferred values
        outward. An auxiliary axis without a declared direction shows larger
        values there.
      </p>
      {!point ? (
        <p className="chart-empty">No accepted results at this frame.</p>
      ) : !visible.length ? (
        <p className="chart-empty">Select at least one metric to display.</p>
      ) : visible.length < 3 ? (
        <p className="chart-empty">
          A radar chart needs at least three selected metrics. Select more
          metrics, or compare one or two metrics in Results.
        </p>
      ) : (
        <RadarPlot
          axes={visible}
          measurement={point}
          ranges={frame.ranges}
          baseline={snapshot.research.baseline.result}
        />
      )}
      {missing && (
        <p className="muted chart-note">
          Missing or nonnumeric observations leave gaps; they are never plotted
          as zero.
        </p>
      )}
      <p className="muted chart-note">
        Baseline = second ring. Better values extend outward; worse values move
        inward. Area is not a score.
        {visible.some(
          (axis) =>
            metricValue({ result: snapshot.research.baseline.result }, axis) ===
            undefined,
        ) &&
          " Axes missing a baseline measurement use the measured range instead."}
      </p>
      <div className="chart-toolbar">
        <span className="muted">
          Amber dots at the edge fall outside the chart’s current scale.
        </span>
        <Button size="sm" icon={RotateCcw} onClick={resetRanges}>
          Reset ranges to this frame
        </Button>
      </div>
    </div>
  );
}

function RadarPlot({
  axes,
  measurement,
  ranges,
  baseline,
}: {
  axes: MetricAxis[];
  measurement: ResultPoint;
  ranges: RangeFrame["ranges"];
  baseline: Snapshot["research"]["baseline"]["result"];
}) {
  const center = 180,
    radius = 106;
  const point = (i: number, fraction: number) => {
    const angle = (i / axes.length) * Math.PI * 2 - Math.PI / 2;
    return [
      center + Math.cos(angle) * radius * fraction,
      center + Math.sin(angle) * radius * fraction,
    ];
  };
  const vertices = axes.map((axis, i) => {
    const value = metricValue(measurement, axis);
    const range = ranges[axis.id];
    if (value === undefined || !range) return undefined;
    const fraction = radarFraction(
      value,
      metricValue({ result: baseline }, axis),
      range,
      axis.direction,
    );
    return {
      value,
      position: point(i, Math.max(0, Math.min(1, fraction))),
      outside: fraction < 0 || fraction > 1,
    };
  });
  const filled = vertices.every((vertex) => vertex !== undefined);
  return (
    <div className="radar">
      <svg
        viewBox="0 0 360 360"
        role="img"
        aria-label={"Selected metrics for " + measurement.id}
      >
        {[0.25, 0.5, 0.75, 1].map((r) => (
          <polygon
            key={r}
            className={r === 0.5 ? "radar-grid baseline-ring" : "radar-grid"}
            points={axes.map((_, i) => point(i, r).join(",")).join(" ")}
          />
        ))}
        {axes.map((axis, i) => {
          const start = point(i, 0),
            end = point(i, 1);
          const label = point(i, 1.32);
          return (
            <g key={axis.id} className={"metric-axis metric-" + axis.source}>
              <line
                className="gridline"
                x1={start[0]}
                y1={start[1]}
                x2={end[0]}
                y2={end[1]}
              />
              <text
                className="axis-label"
                textAnchor="middle"
                x={label[0]}
                y={label[1]}
              >
                {axis.source === "auxiliary" ? "Aux · " : ""}
                {metricLabel(axis)}
                <title>
                  {axis.key +
                    " · " +
                    (axis.direction === "min"
                      ? "minimize"
                      : axis.direction === "max"
                        ? "maximize"
                        : "observation, larger values upward/outward")}
                </title>
              </text>
            </g>
          );
        })}
        <g className="radar-series" aria-label={measurement.id}>
          <path
            className={clsx("series-line", filled && "filled")}
            d={metricPath(
              vertices.map((vertex) => vertex?.position),
              true,
            )}
          />
          {vertices.map((vertex, i) => {
            if (!vertex) return null;
            const axis = axes[i]!;
            const {
              position: [x, y],
              value,
              outside,
            } = vertex;
            return (
              <circle
                key={axis.id}
                cx={x}
                cy={y}
                r={outside ? 6 : 3}
                className={clsx("series-point", outside && "out-of-range")}
              >
                <title>
                  {measurement.id +
                    " · " +
                    axis.key +
                    ": " +
                    display(value) +
                    (outside ? " · outside frozen range" : "")}
                </title>
              </circle>
            );
          })}
          <title>{measurement.id}</title>
        </g>
      </svg>
    </div>
  );
}

export function MetricSelection({
  axes,
  selected,
  onChange,
}: {
  axes: MetricAxis[];
  selected: Set<string>;
  onChange: (update: (current: Set<string>) => Set<string>) => void;
}) {
  return (
    <fieldset className="metric-selection">
      <legend>Chart metrics</legend>
      {axes.map((axis) => (
        <label
          key={axis.id}
          className={clsx("metric-chip", "metric-" + axis.source)}
          title={
            axis.source === "primary"
              ? "Primary objective"
              : "Numeric auxiliary observable"
          }
        >
          <input
            type="checkbox"
            checked={selected.has(axis.id)}
            onChange={(event) => {
              const checked = event.target.checked;
              onChange((current) => {
                const next = new Set(current);
                if (checked) next.add(axis.id);
                else next.delete(axis.id);
                return next;
              });
            }}
          />
          <span className="metric-chip-dot" aria-hidden="true" />
          {axis.key}
          {axis.source === "auxiliary" && <small aria-hidden="true">Aux</small>}
        </label>
      ))}
    </fieldset>
  );
}

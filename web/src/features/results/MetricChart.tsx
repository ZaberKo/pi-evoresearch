import clsx from "clsx";
import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Snapshot, Worker } from "@evo/protocol";
import { Button } from "@/components/ui";
import {
  compactNumber,
  display,
  normalize,
  resultPoints,
  type ResultPoint,
} from "@/lib/model";
import { useChartWidth } from "./useChartWidth";
import "./metric-chart.css";
import {
  metricAxes,
  metricPath,
  metricRangesAt,
  metricValue,
  metricLabel,
  radarFraction,
  type MetricAxis,
  type RangeFrame,
} from "./chart-metrics";

/** Series colours come from `--chart-series-1..N` in the theme. */
const seriesCount = 5;
type Props = { snapshot: Snapshot; visibleAxes?: MetricAxis[] } & (
  | { mode: "radar"; worker: Worker }
  | { mode: "radar"; point: ResultPoint }
  | { mode: "parallel"; points: ResultPoint[]; interactive?: boolean }
);

export function MetricChart(props: Props) {
  const { snapshot, mode } = props;
  const axes = useMemo(() => metricAxes(snapshot), [snapshot]);
  const [selected, setSelected] = useState(
    () =>
      new Set(
        axes.filter((axis) => axis.source === "primary").map((axis) => axis.id),
      ),
  );
  const visible =
    props.visibleAxes ?? axes.filter((axis) => selected.has(axis.id));
  const [frozen, setFrozen] = useState<RangeFrame | null>(null);
  const frame = useMemo(
    () => metricRangesAt(snapshot, axes, frozen),
    [snapshot, axes, frozen],
  );
  const hasResults = resultPoints(snapshot).length > 0;
  useEffect(() => {
    if (hasResults && frame !== frozen) setFrozen(frame);
  }, [hasResults, frame, frozen]);
  const workers =
    mode === "parallel"
      ? props.points
      : "point" in props
        ? [props.point]
        : resultPoints(snapshot).filter(
            (point) => point.worker_id === props.worker.worker_id,
          );
  const missing = workers.some((worker) =>
    visible.some((axis) => metricValue(worker, axis) === undefined),
  );
  return (
    <div
      className="metric-chart"
      aria-label={mode === "radar" ? "Worker radar" : "Frontier coordinates"}
    >
      {!props.visibleAxes && (
        <MetricSelection
          axes={axes}
          selected={selected}
          onChange={setSelected}
        />
      )}
      <p className="muted chart-note">
        PF membership uses all primary objectives. Axes follow the declared
        min/max direction, with preferred values{" "}
        {mode === "radar" ? "outward" : "at the top"}. An auxiliary axis without
        a declared direction shows larger values there.
      </p>
      {!workers.length ? (
        <p className="chart-empty">No accepted results at this frame.</p>
      ) : !visible.length ? (
        <p className="chart-empty">Select at least one metric to display.</p>
      ) : mode === "radar" && visible.length < 3 ? (
        <p className="chart-empty">
          A radar chart needs at least three selected metrics. Read the values
          below, or compare one or two metrics in Results.
        </p>
      ) : (
        <MetricPlot
          axes={visible}
          workers={workers}
          ranges={frame.ranges}
          baseline={snapshot.research.baseline.result}
          mode={mode}
          interactive={props.mode === "parallel" && props.interactive}
        />
      )}
      {missing && (
        <p className="muted chart-note">
          Missing or nonnumeric observations leave gaps; they are never plotted
          as zero.
        </p>
      )}
      {mode === "radar" && (
        <p className="muted chart-note">
          Baseline = second ring. Better values extend outward; worse values
          move inward. Area is not a score.
          {visible.some(
            (axis) =>
              metricValue(
                { result: snapshot.research.baseline.result },
                axis,
              ) === undefined,
          ) &&
            " Axes missing a baseline measurement use the measured range instead."}
        </p>
      )}
      <div className="chart-toolbar">
        <span className="muted">
          {mode === "radar"
            ? "Fixed scale · baseline at 50% radius."
            : "Fixed ranges · equal bounds centered."}{" "}
          Out-of-range values are marked amber.
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={RotateCcw}
          onClick={() => setFrozen(metricRangesAt(snapshot, axes, null))}
        >
          Reset ranges to this frame
        </Button>
      </div>
    </div>
  );
}

function MetricPlot({
  axes,
  workers,
  ranges,
  mode,
  baseline,
  interactive,
}: {
  axes: MetricAxis[];
  workers: ResultPoint[];
  ranges: RangeFrame["ranges"];
  mode: "radar" | "parallel";
  baseline: Snapshot["research"]["baseline"]["result"];
  interactive?: boolean;
}) {
  const { ref, width: containerWidth } = useChartWidth();
  const radar = mode === "radar";
  const width = radar ? 360 : Math.max(containerWidth, axes.length * 200);
  const height = radar ? 360 : 290;
  const center = 180,
    radius = 106;
  const point = (i: number, fraction: number) => {
    if (!radar)
      return [
        axes.length === 1
          ? width / 2
          : 70 + (i * (width - 140)) / (axes.length - 1),
        height - 54 - fraction * (height - 114),
      ];
    const angle = (i / axes.length) * Math.PI * 2 - Math.PI / 2;
    return [
      center + Math.cos(angle) * radius * fraction,
      center + Math.sin(angle) * radius * fraction,
    ];
  };
  const fraction = (value: number, axis: MetricAxis) =>
    radar
      ? radarFraction(
          value,
          metricValue({ result: baseline }, axis),
          ranges[axis.id]!,
          axis.direction,
        )
      : normalize(value, ranges[axis.id]!, axis.direction ?? "max");
  return (
    <div ref={ref} className={radar ? "radar" : "wide-chart"}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={radar ? undefined : { width, maxWidth: "none" }}
        role="img"
        aria-label={
          radar
            ? "Selected metrics for " + workers[0]!.id
            : "Pareto frontier parallel coordinates"
        }
      >
        {radar &&
          [0.25, 0.5, 0.75, 1].map((r) => (
            <polygon
              key={r}
              className={r === 0.5 ? "radar-grid baseline-ring" : "radar-grid"}
              points={axes.map((_, i) => point(i, r).join(",")).join(" ")}
            />
          ))}
        {axes.map((axis, i) => {
          const start = point(i, 0),
            end = point(i, 1);
          const label = radar ? point(i, 1.32) : [end[0], 22];
          const range = ranges[axis.id];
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
              {!radar && range && (
                <>
                  <text
                    className="axis-label"
                    textAnchor="middle"
                    x={end[0]}
                    y={42}
                  >
                    {compactNumber(
                      range[axis.direction === "min" ? 0 : 1],
                    )}{" "}
                  </text>
                  <text
                    className="axis-label"
                    textAnchor="middle"
                    x={start[0]}
                    y={height - 30}
                  >
                    {compactNumber(range[axis.direction === "min" ? 1 : 0])}
                  </text>
                </>
              )}
            </g>
          );
        })}
        {workers.map((worker, index) => {
          const values = axes.map((axis) => metricValue(worker, axis));
          const points = axes.map((axis, i) => {
            const value = values[i],
              range = ranges[axis.id];
            return value === undefined || !range
              ? undefined
              : point(i, Math.max(0, Math.min(1, fraction(value, axis))));
          });
          const filled = radar && points.every((p) => p !== undefined);
          return (
            <g
              key={worker.id}
              className={`parallel-candidate series-${(index % seriesCount) + 1}`}
              data-candidate-id={interactive ? worker.id : undefined}
              tabIndex={interactive ? 0 : undefined}
              role={interactive ? "button" : undefined}
              aria-label={worker.id}
            >
              <path
                className={clsx("series-line", filled && "filled")}
                fill={filled ? undefined : "none"}
                d={metricPath(points, radar)}
              />
              {axes.map((axis, i) => {
                const p = points[i],
                  value = values[i],
                  range = ranges[axis.id];
                if (!p || value === undefined || !range) return null;
                const position = fraction(value, axis);
                const outside = position < 0 || position > 1;
                return (
                  <circle
                    key={axis.id}
                    cx={p[0]}
                    cy={p[1]}
                    r={outside ? 6 : 3}
                    className={clsx("series-point", outside && "out-of-range")}
                  >
                    {!interactive && (
                      <title>
                        {worker.id +
                          " · " +
                          axis.key +
                          ": " +
                          display(value) +
                          (outside ? " · outside frozen range" : "")}
                      </title>
                    )}
                  </circle>
                );
              })}
              {!interactive && <title>{worker.id}</title>}
            </g>
          );
        })}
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

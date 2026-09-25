import { useEffect, useMemo, useState } from "react";
import type { Snapshot, Worker } from "../../src/protocol";
import {
  compactNumber,
  display,
  normalize,
  resultPoints,
  type ResultPoint,
} from "./model";
import {
  metricAxes,
  metricPath,
  metricRangesAt,
  metricValue,
  radarFraction,
  type MetricAxis,
  type RangeFrame,
} from "./chart-metrics";

const palette = ["#70e5bb", "#c4a3ff", "#f7c875", "#85b9ff", "#ef969e"];
type Props = { snapshot: Snapshot; visibleAxes?: MetricAxis[] } & (
  | { mode: "radar"; worker: Worker }
  | { mode: "radar"; point: ResultPoint }
  | { mode: "parallel"; points: ResultPoint[]; onSelect: (id: string) => void }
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
      <p className="muted">
        PF membership uses all primary objectives. Axes follow the declared
        min/max direction, with preferred values{" "}
        {mode === "radar" ? "outward" : "at the top"}. An auxiliary axis without
        a declared direction shows larger values there.
      </p>
      {!workers.length ? (
        <p className="muted">No accepted results at this frame.</p>
      ) : !visible.length ? (
        <p className="muted">Select at least one metric to display.</p>
      ) : mode === "radar" && visible.length < 3 ? (
        <p className="muted">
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
          onSelect={props.mode === "parallel" ? props.onSelect : undefined}
        />
      )}
      {missing && (
        <p className="muted">
          Missing or nonnumeric observations leave gaps; they are never plotted
          as zero.
        </p>
      )}
      {mode === "radar" && (
        <p className="muted">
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
        <button onClick={() => setFrozen(metricRangesAt(snapshot, axes, null))}>
          Reset ranges to this frame
        </button>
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
  onSelect,
}: {
  axes: MetricAxis[];
  workers: ResultPoint[];
  ranges: RangeFrame["ranges"];
  mode: "radar" | "parallel";
  baseline: Snapshot["research"]["baseline"]["result"];
  onSelect?: (id: string) => void;
}) {
  const radar = mode === "radar";
  const width = radar ? 360 : Math.max(660, axes.length * 150);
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
    <div className={radar ? "radar" : "wide-chart"}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={radar ? undefined : { minWidth: Math.min(width, 1000) }}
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
                {axis.key}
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
                    {compactNumber(range[axis.direction === "min" ? 0 : 1])}{" "}
                    {axis.direction === "min" ? "↓" : "↑"}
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
          const color = palette[index % palette.length];
          return (
            <g
              key={worker.id}
              className="parallel-candidate"
              tabIndex={onSelect ? 0 : undefined}
              role={onSelect ? "button" : undefined}
              aria-label={worker.id}
              onClick={() => onSelect?.(worker.id)}
              onKeyDown={(event) => {
                if (onSelect && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  onSelect(worker.id);
                }
              }}
            >
              <path
                d={metricPath(points, radar)}
                fill={
                  radar && points.every((p) => p !== undefined)
                    ? "#70e5bb33"
                    : "none"
                }
                stroke={color}
                strokeWidth="2.5"
                opacity=".8"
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
                    fill={outside ? "#f7c875" : color}
                  >
                    <title>
                      {worker.id +
                        " · " +
                        axis.key +
                        ": " +
                        display(value) +
                        (outside ? " · outside frozen range" : "")}
                    </title>
                  </circle>
                );
              })}
              <title>{worker.id}</title>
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
          className={"metric-" + axis.source}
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
          {axis.key}
          {axis.source === "auxiliary" && <small aria-hidden="true">Aux</small>}
        </label>
      ))}
    </fieldset>
  );
}

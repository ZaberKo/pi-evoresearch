import { useMemo, useState } from "react";
import type { Snapshot } from "../../src/protocol";
import {
  resultPoints,
  type ResultPoint,
  display,
  duration,
  frontier,
  normalize,
  compactNumber,
} from "./model";
import { MetricChart, MetricSelection } from "./MetricChart";
import {
  metricAxes,
  metricValue,
  displayFrontier,
  type MetricAxis,
} from "./chart-metrics";
const frame = {
  width: 660,
  height: 235,
  left: 56,
  right: 26,
  top: 24,
  bottom: 40,
};
function Empty() {
  return (
    <div className="empty compact">
      No measured values for this selection.
      <span>Missing measurements are never plotted as zero.</span>
    </div>
  );
}
export function Results({
  snapshot,
  onSelect,
}: {
  snapshot: Snapshot;
  onSelect: (id: string) => void;
}) {
  const axes = useMemo(() => metricAxes(snapshot), [snapshot]);
  const [selected, setSelected] = useState(
    () => new Set(axes.filter((a) => a.source === "primary").map((a) => a.id)),
  );
  const visible = axes.filter((a) => selected.has(a.id));
  const measured = resultPoints(snapshot);
  const pf = frontier(measured, snapshot.task.primary);
  const [axis, setAxis] = useState<"elapsed" | "count">("elapsed");
  const projection = visible.slice(0, 2);
  return (
    <div className="results">
      <section className="chart-card results-metrics">
        <MetricSelection
          axes={axes}
          selected={selected}
          onChange={setSelected}
        />
        <p className="muted">
          Applies to all charts below, in the order shown: primary objectives,
          then numeric auxiliary observations. Missing values are omitted.
        </p>
      </section>
      <div className="section-heading">
        <div>
          <p className="eyebrow">MEASURED PROGRESS</p>
          <h2>Every result tells a story.</h2>
        </div>
        <div className="segmented">
          <button
            className={axis === "elapsed" ? "active" : ""}
            onClick={() => setAxis("elapsed")}
          >
            Elapsed time
          </button>
          <button
            className={axis === "count" ? "active" : ""}
            onClick={() => setAxis("count")}
          >
            Valid completions
          </button>
        </div>
      </div>
      {!visible.length && (
        <p className="muted">
          Select metrics above to show progress and trade-offs.
        </p>
      )}
      <div className="chart-grid">
        {visible.map((o) => (
          <section className="chart-card" key={o.id}>
            <div className="chart-heading">
              <h3>
                {o.source === "auxiliary" && "Aux · "}
                {o.key}
              </h3>
              <span>
                {o.direction === "min"
                  ? "↓ minimize"
                  : o.direction === "max"
                    ? "↑ maximize"
                    : "Observation"}
              </span>
            </div>
            <p className="muted">
              {
                snapshot.task[o.source].find((a) => a.key === o.key)
                  ?.description
              }
            </p>
            <p className="muted">
              {o.direction
                ? "Points show measured results; the step line shows the best value so far."
                : "Connected points show measurements over time; no improvement direction is declared."}
            </p>
            <Progress
              objective={o}
              points={measured}
              createdAt={snapshot.research.created_at}
              axis={axis}
              onSelect={onSelect}
            />
          </section>
        ))}
      </div>
      <section className="chart-card">
        <div className="chart-heading">
          <div>
            <p className="eyebrow">POPULATION FRONTIER</p>
            <h3>Best measured candidates</h3>
          </div>
          <span className="pill">{pf.length} research PF</span>
        </div>
        <p className="muted">
          Plot: first two checked metrics and their frontier. Research PF: all
          primary objectives, shown in the candidate list and parallel
          coordinates below.
        </p>
        {projection.length ? (
          <Scatter points={measured} axes={projection} onSelect={onSelect} />
        ) : (
          <p className="muted">Select at least one metric above.</p>
        )}
        <div className="frontier-list">
          {pf.map((w) => (
            <button key={w.id} onClick={() => onSelect(w.id)}>
              <code>{w.id}</code>
              <span>
                {visible
                  .map((a) => a.key + ": " + display(metricValue(w, a)))
                  .join(" · ")}
              </span>
            </button>
          ))}
        </div>
      </section>
      <section className="chart-card">
        <h3>Parallel coordinates</h3>
        <MetricChart
          snapshot={snapshot}
          mode="parallel"
          points={pf}
          onSelect={onSelect}
          visibleAxes={visible}
        />
      </section>
    </div>
  );
}
function Progress({
  objective: o,
  points,
  createdAt,
  axis,
  onSelect,
}: {
  objective: MetricAxis;
  points: ResultPoint[];
  createdAt: number;
  axis: "elapsed" | "count";
  onSelect: (id: string) => void;
}) {
  const samples = points.flatMap((w, index) => {
    const value = metricValue(w, o);
    return value === undefined ? [] : [{ w, index, value }];
  });
  if (!samples.length) return <Empty />;
  const values = samples.map((s) => s.value);
  let low = Math.min(...values),
    high = Math.max(...values);
  const span = high - low || Math.abs(high) * 0.1 || 1;
  const padding =
    (Number.isFinite(span) ? span : Math.max(Math.abs(low), Math.abs(high))) *
    0.12;
  low = Math.max(-Number.MAX_VALUE, low - padding);
  high = Math.min(Number.MAX_VALUE, high + padding);
  const xs = samples.map(({ w, index }) =>
    axis === "count" ? index : Math.max(0, w.accepted_at - createdAt),
  );
  const maxX = Math.max(
    1,
    axis === "count"
      ? points.length - 1
      : Math.max(...points.map((w) => Math.max(0, w.accepted_at - createdAt))),
  );
  const px = (x: number) =>
    frame.left + (x / maxX) * (frame.width - frame.left - frame.right);
  const py = (y: number) =>
    frame.height -
    frame.bottom -
    normalize(y, [low, high], "max") *
      (frame.height - frame.top - frame.bottom);
  // Convex interpolation avoids overflowing high - low for finite extremes.
  const tick = (fraction: number) => low * (1 - fraction) + high * fraction;
  let best = o.direction === "max" ? -Infinity : Infinity;
  let bestId = "";
  let path = "";
  const sources: string[] = [];
  samples.forEach(({ w }, i) => {
    const value = values[i]!;
    if (!o.direction || (o.direction === "max" ? value > best : value < best)) {
      best = value;
      bestId = w.id;
    }
    sources.push(bestId);
    path +=
      i === 0
        ? "M" + px(xs[i]!) + "," + py(best)
        : !o.direction
          ? " L" + px(xs[i]!) + "," + py(best)
          : " H" + px(xs[i]!) + " V" + py(best);
  });
  return (
    <svg
      className="plot"
      viewBox={"0 0 " + frame.width + " " + frame.height}
      role="img"
      aria-label={
        o.key +
        (o.direction
          ? " measured results and historical best"
          : " measured results")
      }
    >
      {[0, 0.5, 1].map((t) => (
        <g key={t}>
          <line
            className="gridline"
            x1={frame.left}
            x2={frame.width - frame.right}
            y1={py(tick(t))}
            y2={py(tick(t))}
          />
          <text
            className="axis-label"
            x={frame.left - 10}
            y={py(tick(t)) + 4}
            textAnchor="end"
          >
            {compactNumber(tick(t))}
          </text>
        </g>
      ))}
      <path d={path} fill="none" stroke="#70e5bb" strokeWidth="2.5" />
      {samples.map(({ w }, i) => (
        <circle
          className="data-point"
          tabIndex={0}
          role="button"
          aria-label={w.id + " " + o.key + " " + values[i]}
          key={w.id}
          cx={px(xs[i]!)}
          cy={py(values[i]!)}
          r={5}
          onClick={() => onSelect(w.id)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSelect(w.id);
          }}
        >
          <title>
            {w.id +
              " · " +
              display(values[i]) +
              (o.direction
                ? " · historical best from " + sources[i]
                : " · measured observation")}
          </title>
        </circle>
      ))}
      <text className="axis-label" x={frame.left} y={frame.height - 10}>
        0
      </text>
      <text
        className="axis-label"
        x={frame.width - frame.right}
        y={frame.height - 10}
        textAnchor="end"
      >
        {axis === "count"
          ? points.length - 1 + " valid workers"
          : duration(maxX)}
      </text>
    </svg>
  );
}
function Scatter({
  points,
  axes,
  onSelect,
}: {
  points: ResultPoint[];
  axes: MetricAxis[];
  onSelect: (id: string) => void;
}) {
  const measured = points.filter((w) =>
    axes.every((a) => metricValue(w, a) !== undefined),
  );
  if (!measured.length) return <Empty />;
  const [x, y] = axes;
  const ranges = axes.map((a) => {
    const values = measured.map((w) => metricValue(w, a)!);
    return [Math.min(...values), Math.max(...values)] as [number, number];
  });
  // Padding in screen space remains finite even for extreme numeric observations.
  const position = (w: ResultPoint, index: number) =>
    0.08 +
    0.84 * normalize(metricValue(w, axes[index]!)!, ranges[index]!, "max");
  const sx = (w: ResultPoint) =>
    frame.left + position(w, 0) * (frame.width - frame.left - frame.right);
  const sy = (w: ResultPoint) =>
    y
      ? frame.height -
        frame.bottom -
        position(w, 1) * (frame.height - frame.top - frame.bottom)
      : (frame.top + frame.height - frame.bottom) / 2;
  const pf = displayFrontier(measured, axes).sort((a, b) => {
    const av = metricValue(a, x!)!,
      bv = metricValue(b, x!)!;
    return av < bv ? -1 : av > bv ? 1 : 0;
  });
  const ids = new Set(pf.map((w) => w.id));
  return (
    <>
      <p className="muted">
        {axes.every((a) => a.direction)
          ? "Mint points mark the displayed frontier. Connecting segments are a visual guide, not additional measured candidates."
          : "No frontier is inferred because a displayed metric has no min/max direction."}{" "}
        {axes.length === 1 &&
          "One selected metric: points are shown on a single axis."}{" "}
        Axes fit the results at this history position.
      </p>
      <svg
        className="plot frontier-plot"
        viewBox={`0 0 ${frame.width} ${frame.height + 15}`}
        role="img"
        aria-label={x!.key + (y ? " versus " + y.key : " measured candidates")}
      >
        <line
          className="gridline"
          x1={frame.left}
          x2={frame.width - frame.right}
          y1={frame.height - frame.bottom}
          y2={frame.height - frame.bottom}
        />
        {y && (
          <line
            className="gridline"
            x1={frame.left}
            x2={frame.left}
            y1={frame.top}
            y2={frame.height - frame.bottom}
          />
        )}
        {y && pf.length > 1 && (
          <path
            className="frontier-curve"
            d={pf.map((w, i) => `${i ? "L" : "M"}${sx(w)},${sy(w)}`).join(" ")}
            fill="none"
            stroke="#70e5bb"
            strokeWidth="2"
          />
        )}
        {measured.map((w) => (
          <circle
            key={w.id}
            className="data-point"
            tabIndex={0}
            role="button"
            aria-label={w.id}
            cx={sx(w)}
            cy={sy(w)}
            r={ids.has(w.id) ? 6 : 4}
            style={{ fill: ids.has(w.id) ? "#70e5bb" : "#8a9caa" }}
            onClick={() => onSelect(w.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(w.id);
              }
            }}
          >
            <title>
              {w.id +
                axes
                  .map((a) => "\n" + a.key + ": " + display(metricValue(w, a)))
                  .join("") +
                (ids.has(w.id) ? "\nDisplayed frontier" : "")}
            </title>
          </circle>
        ))}
        <text
          className="axis-label"
          x={frame.width / 2}
          y={frame.height + 8}
          textAnchor="middle"
        >
          {x!.key} · {x!.direction ?? "observation"} ·{" "}
          {compactNumber(ranges[0]![0])} → {compactNumber(ranges[0]![1])}
        </text>
        {y && (
          <text className="axis-label" x={frame.left} y={14}>
            {y.key} · {y.direction ?? "observation"} ·{" "}
            {compactNumber(ranges[1]![0])} → {compactNumber(ranges[1]![1])}
          </text>
        )}
      </svg>
    </>
  );
}

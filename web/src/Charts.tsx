import { useEffect, useMemo, useState } from "react";
import type { Objective, Snapshot, Worker } from "../../src/protocol";
import {
  bounds,
  completed,
  display,
  duration,
  frontier,
  normalize,
  compactNumber,
  rangesAt,
  type RangeFrame,
} from "./model";
import { MetricChart } from "./MetricChart";
type Ranges = Record<string, [number, number]>;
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
      No accepted results at this point.
      <span>Unmeasured candidates are never plotted as zero.</span>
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
  const objectives = snapshot.research.task.primary;
  const measured = useMemo(
    () => completed(snapshot.workers, objectives),
    [snapshot.workers, objectives],
  );
  const pf = useMemo(
    () => frontier(snapshot.workers, objectives),
    [snapshot.workers, objectives],
  );
  const [axis, setAxis] = useState<"elapsed" | "count">("elapsed");
  const [rangeFrame, setRangeFrame] = useState<RangeFrame | null>(null);
  // Freeze ranges only after measurements exist. A replay begins with its own known range.
  const effectiveFrame = rangesAt(snapshot, rangeFrame);
  useEffect(() => {
    if (measured.length && effectiveFrame !== rangeFrame)
      setRangeFrame(effectiveFrame);
  }, [effectiveFrame, rangeFrame, measured.length]);
  const currentRanges = effectiveFrame.ranges;
  const resetRanges = () =>
    setRangeFrame({
      seq: snapshot.as_of_seq,
      ranges: bounds(measured, objectives),
    });
  const [xKey, setXKey] = useState(objectives[0]?.key ?? "");
  const [yKey, setYKey] = useState(objectives[1]?.key ?? "");
  return (
    <div className="results">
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
      <div className="chart-grid">
        {objectives.map((o) => (
          <section className="chart-card" key={o.key}>
            <div className="chart-heading">
              <h3>{o.key}</h3>
              <span>{o.direction === "min" ? "↓ minimize" : "↑ maximize"}</span>
            </div>
            <p className="muted">{o.description}</p>
            {measured.length ? (
              <Progress
                objective={o}
                workers={measured}
                createdAt={snapshot.research.created_at}
                axis={axis}
                onSelect={onSelect}
              />
            ) : (
              <Empty />
            )}
          </section>
        ))}
      </div>
      <section className="chart-card">
        <div className="chart-heading">
          <div>
            <p className="eyebrow">POPULATION FRONTIER</p>
            <h3>
              {objectives.length >= 3
                ? "Parallel coordinates"
                : objectives.length === 2
                  ? "Objective trade-offs"
                  : "Best measured candidates"}
            </h3>
          </div>
          <span className="pill">
            {pf.length} {objectives.length > 1 ? "PF" : "best"}
          </span>
        </div>
        <p className="muted">
          Frontier membership uses all primary objectives. Select a measured
          candidate to inspect its evidence.
        </p>
        {measured.length > 0 && objectives.length === 2 && (
          <div className="chart-toolbar">
            <span className="muted">
              Fixed ranges · out-of-range results marked amber at the edge
            </span>
            <button onClick={resetRanges}>Reset ranges to this frame</button>
          </div>
        )}
        {!measured.length ? (
          <Empty />
        ) : objectives.length >= 3 ? (
          <MetricChart
            snapshot={snapshot}
            mode="parallel"
            workers={pf}
            onSelect={onSelect}
          />
        ) : objectives.length === 2 ? (
          <Scatter
            workers={measured}
            pf={pf}
            x={objectives[0]!}
            y={objectives[1]!}
            ranges={currentRanges}
            onSelect={onSelect}
          />
        ) : (
          <div className="frontier-list">
            {pf.map((w) => (
              <button key={w.worker_id} onClick={() => onSelect(w.worker_id)}>
                <code>{w.worker_id}</code>
                <strong>
                  {display(w.metrics?.primary[objectives[0]?.key ?? ""])}
                </strong>
              </button>
            ))}
          </div>
        )}
      </section>
      {objectives.length < 3 && measured.length > 0 && (
        <section className="chart-card">
          <h3>Parallel coordinates</h3>
          <MetricChart
            snapshot={snapshot}
            mode="parallel"
            workers={pf}
            onSelect={onSelect}
          />
        </section>
      )}
      {objectives.length >= 3 && (
        <section className="chart-card">
          <div className="chart-heading">
            <h3>Two-axis projection</h3>
            <div className="chart-toolbar">
              <select
                aria-label="Horizontal objective"
                value={xKey}
                onChange={(e) => setXKey(e.target.value)}
              >
                {objectives.map((o) => (
                  <option key={o.key}>{o.key}</option>
                ))}
              </select>
              <select
                aria-label="Vertical objective"
                value={yKey}
                onChange={(e) => setYKey(e.target.value)}
              >
                {objectives.map((o) => (
                  <option key={o.key}>{o.key}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="muted">
            PF highlights still use every objective, not only these two axes.
          </p>
          {measured.length ? (
            <Scatter
              workers={measured}
              pf={pf}
              x={objectives.find((o) => o.key === xKey) ?? objectives[0]!}
              y={objectives.find((o) => o.key === yKey) ?? objectives[1]!}
              ranges={currentRanges}
              onSelect={onSelect}
            />
          ) : (
            <Empty />
          )}
        </section>
      )}
    </div>
  );
}
function Progress({
  objective: o,
  workers,
  createdAt,
  axis,
  onSelect,
}: {
  objective: Objective;
  workers: Worker[];
  createdAt: number;
  axis: "elapsed" | "count";
  onSelect: (id: string) => void;
}) {
  const values = workers.map((w) => w.metrics!.primary[o.key]!);
  let low = Math.min(...values),
    high = Math.max(...values);
  const span = high - low || Math.abs(high) * 0.1 || 1;
  low -= span * 0.12;
  high += span * 0.12;
  const xs = workers.map((w, i) =>
    axis === "count"
      ? i + 1
      : Math.max(0, (w.completed_at ?? w.created_at) - createdAt),
  );
  const maxX = Math.max(...xs, 1);
  const px = (x: number) =>
    frame.left + (x / maxX) * (frame.width - frame.left - frame.right);
  const py = (y: number) =>
    frame.height -
    frame.bottom -
    ((y - low) / (high - low)) * (frame.height - frame.top - frame.bottom);
  let best = o.direction === "max" ? -Infinity : Infinity;
  let bestId = "";
  let path = "";
  const sources: string[] = [];
  workers.forEach((w, i) => {
    const value = values[i]!;
    if (o.direction === "max" ? value > best : value < best) {
      best = value;
      bestId = w.worker_id;
    }
    sources.push(bestId);
    path +=
      i === 0
        ? "M" + px(xs[i]!) + "," + py(best)
        : " H" + px(xs[i]!) + " V" + py(best);
  });
  return (
    <svg
      className="plot"
      viewBox={"0 0 " + frame.width + " " + frame.height}
      role="img"
      aria-label={o.key + " measured results and historical best"}
    >
      {[0, 0.5, 1].map((t) => (
        <g key={t}>
          <line
            className="gridline"
            x1={frame.left}
            x2={frame.width - frame.right}
            y1={py(low + t * (high - low))}
            y2={py(low + t * (high - low))}
          />
          <text
            className="axis-label"
            x={frame.left - 10}
            y={py(low + t * (high - low)) + 4}
            textAnchor="end"
          >
            {compactNumber(low + t * (high - low))}
          </text>
        </g>
      ))}
      <path d={path} fill="none" stroke="#70e5bb" strokeWidth="2.5" />
      {workers.map((w, i) => (
        <circle
          className="data-point"
          tabIndex={0}
          role="button"
          aria-label={w.worker_id + " " + o.key + " " + values[i]}
          key={w.worker_id}
          cx={px(xs[i]!)}
          cy={py(values[i]!)}
          r={5}
          onClick={() => onSelect(w.worker_id)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSelect(w.worker_id);
          }}
        >
          <title>
            {w.worker_id +
              " · " +
              display(values[i]) +
              " · historical best from " +
              sources[i]}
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
        {axis === "count" ? workers.length + " valid workers" : duration(maxX)}
      </text>
    </svg>
  );
}
function Scatter({
  workers,
  pf,
  x,
  y,
  ranges,
  onSelect,
}: {
  workers: Worker[];
  pf: Worker[];
  x: Objective;
  y: Objective;
  ranges: Ranges;
  onSelect: (id: string) => void;
}) {
  const range = ranges;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  const sx = (v: number) =>
    frame.left +
    clamp(normalize(v, range[x.key]!, "max")) *
      (frame.width - frame.left - frame.right);
  const sy = (v: number) =>
    frame.height -
    frame.bottom -
    clamp(normalize(v, range[y.key]!, "max")) *
      (frame.height - frame.top - frame.bottom);
  const outside = (w: Worker) =>
    [x, y].some(
      (o) =>
        w.metrics!.primary[o.key]! < range[o.key]![0] ||
        w.metrics!.primary[o.key]! > range[o.key]![1],
    );
  const ids = new Set(pf.map((w) => w.worker_id));
  return (
    <svg
      className="plot"
      viewBox={"0 0 " + frame.width + " " + (frame.height + 15)}
      role="img"
      aria-label={x.key + " versus " + y.key}
    >
      <line
        className="gridline"
        x1={frame.left}
        x2={frame.width - frame.right}
        y1={frame.height - frame.bottom}
        y2={frame.height - frame.bottom}
      />
      <line
        className="gridline"
        x1={frame.left}
        x2={frame.left}
        y1={frame.top}
        y2={frame.height - frame.bottom}
      />
      {workers.map((w) => (
        <circle
          key={w.worker_id}
          className="data-point"
          tabIndex={0}
          role="button"
          aria-label={w.worker_id}
          style={{
            fill: outside(w)
              ? "#f7c875"
              : ids.has(w.worker_id)
                ? "#70e5bb"
                : "#6b7783",
            opacity: ids.has(w.worker_id) ? 1 : 0.6,
          }}
          cx={sx(w.metrics!.primary[x.key]!)}
          cy={sy(w.metrics!.primary[y.key]!)}
          r={ids.has(w.worker_id) ? 6 : 4}
          onClick={() => onSelect(w.worker_id)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSelect(w.worker_id);
          }}
        >
          <title>
            {w.worker_id +
              "\n" +
              x.key +
              ": " +
              display(w.metrics!.primary[x.key]) +
              "\n" +
              y.key +
              ": " +
              display(w.metrics!.primary[y.key]) +
              (ids.has(w.worker_id) ? "\nPareto frontier" : "") +
              (outside(w) ? "\nOutside fixed range" : "")}
          </title>
        </circle>
      ))}
      <text
        className="axis-label"
        x={frame.width / 2}
        y={frame.height + 8}
        textAnchor="middle"
      >
        {x.key} · {x.direction} · {compactNumber(range[x.key]![0])} →{" "}
        {compactNumber(range[x.key]![1])}
      </text>
      <text className="axis-label" x={frame.left} y={14}>
        {y.key} · {y.direction} · {compactNumber(range[y.key]![0])} →{" "}
        {compactNumber(range[y.key]![1])}
      </text>
    </svg>
  );
}

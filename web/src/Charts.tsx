import { useChartWidth } from "./useChartWidth";
import { workerDescription } from "../../src/domain/worker";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  metricLabel,
  displayFrontier,
  type MetricAxis,
} from "./chart-metrics";
const chartFrame = {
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
  const [preview, setPreview] = useState<{
    id: string;
    anchor: Element;
    focusAction: boolean;
  } | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelClose = () => clearTimeout(closing.current);
  const close = () => {
    cancelClose();
    setPreview(null);
  };
  const scheduleClose = () => {
    cancelClose();
    closing.current = setTimeout(() => {
      if (!document.activeElement?.closest(".candidate-preview"))
        setPreview(null);
    }, 220);
  };
  const show = (target: EventTarget | null, focusAction = false) => {
    const anchor =
      target instanceof Element
        ? target.closest<HTMLElement>("[data-candidate-id]")
        : null;
    if (anchor) {
      cancelClose();
      setPreview((current) =>
        current?.anchor === anchor && current.focusAction === focusAction
          ? current
          : { id: anchor.dataset.candidateId!, anchor, focusAction },
      );
    }
    return Boolean(anchor);
  };
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (event.type === "keydown" && (event as KeyboardEvent).key !== "Escape")
        return;
      if (
        event.type === "pointerdown" &&
        event.target instanceof Element &&
        event.target.closest("[data-candidate-id], .candidate-preview")
      )
        return;
      clearTimeout(closing.current);
      setPreview(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      clearTimeout(closing.current);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, []);
  const candidate = measured.find((point) => point.id === preview?.id);
  return (
    <div
      className="results"
      onPointerOver={(event) => show(event.target)}
      onPointerOut={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("[data-candidate-id]")
        )
          scheduleClose();
      }}
      onFocus={(event) => show(event.target)}
      onBlur={(event) => {
        if (
          !(
            event.relatedTarget instanceof Element &&
            event.relatedTarget.closest(
              "[data-candidate-id], .candidate-preview",
            )
          )
        )
          scheduleClose();
      }}
      onPointerUp={(event) => {
        if (event.pointerType !== "mouse") show(event.target);
      }}
      onKeyDown={(event) => {
        if (
          (event.key === "Enter" || event.key === " ") &&
          show(event.target, true)
        )
          event.preventDefault();
      }}
    >
      {candidate && (
        <CandidatePreview
          key={candidate.id}
          point={candidate}
          snapshot={snapshot}
          axes={visible}
          onClose={close}
          anchor={preview!.anchor}
          focusAction={preview!.focusAction}
          onPointerEnter={cancelClose}
          onPointerLeave={scheduleClose}
          onOpen={() => onSelect(candidate.id)}
        />
      )}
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
        <div className="metric-legend">
          <span className="metric-label metric-primary">
            ● Primary objective
          </span>
          <span className="metric-label metric-auxiliary">
            ● Auxiliary observation
          </span>
        </div>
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
              <h3 className={`metric-label metric-${o.source}`}>
                {o.source === "auxiliary" && "Aux · "}
                {metricLabel(o)}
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
          <Scatter points={measured} axes={projection} />
        ) : (
          <p className="muted">Select at least one metric above.</p>
        )}
        <div className="frontier-list">
          {pf.map((w) => (
            <button key={w.id} data-candidate-id={w.id}>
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
          interactive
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
}: {
  objective: MetricAxis;
  points: ResultPoint[];
  createdAt: number;
  axis: "elapsed" | "count";
}) {
  const { ref, width } = useChartWidth();
  const frame = { ...chartFrame, width };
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
  let path = "";
  samples.forEach((_, i) => {
    const value = values[i]!;
    if (!o.direction || (o.direction === "max" ? value > best : value < best)) {
      best = value;
    }
    path +=
      i === 0
        ? "M" + px(xs[i]!) + "," + py(best)
        : !o.direction
          ? " L" + px(xs[i]!) + "," + py(best)
          : " H" + px(xs[i]!) + " V" + py(best);
  });
  return (
    <div ref={ref}>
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
        <path
          d={path}
          fill="none"
          stroke={o.source === "primary" ? "#70e5bb" : "#c4a3ff"}
          strokeWidth="2.5"
        />
        {samples.map(({ w }, i) => (
          <circle
            data-candidate-id={w.id}
            className="data-point"
            tabIndex={0}
            role="button"
            aria-label={w.id + " " + o.key + " " + values[i]}
            style={{ fill: o.source === "primary" ? "#70e5bb" : "#c4a3ff" }}
            key={w.id}
            cx={px(xs[i]!)}
            cy={py(values[i]!)}
            r={5}
          />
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
    </div>
  );
}
function Scatter({
  points,
  axes,
}: {
  points: ResultPoint[];
  axes: MetricAxis[];
}) {
  const { ref, width } = useChartWidth();
  const frame = { ...chartFrame, width };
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
      <div ref={ref}>
        <svg
          className="plot frontier-plot"
          viewBox={`0 0 ${frame.width} ${frame.height + 15}`}
          role="img"
          aria-label={
            x!.key + (y ? " versus " + y.key : " measured candidates")
          }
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
          {axes.map((a, index) => {
            const range = ranges[index]!;
            const fractions = range[0] === range[1] ? [0.5] : [0, 0.5, 1];
            return fractions.map((t) => {
              const value = range[0] * (1 - t) + range[1] * t;
              const px =
                frame.left +
                (0.08 + 0.84 * t) * (frame.width - frame.left - frame.right);
              const py =
                frame.height -
                frame.bottom -
                (0.08 + 0.84 * t) * (frame.height - frame.top - frame.bottom);
              return (
                <g key={`${a.id}:${t}`} className="frontier-tick">
                  {index === 0 ? (
                    <>
                      <line
                        className="gridline"
                        x1={px}
                        x2={px}
                        y1={frame.height - frame.bottom}
                        y2={frame.height - frame.bottom + 5}
                      />
                      <text
                        className="axis-label"
                        x={px}
                        y={frame.height - frame.bottom + 20}
                        textAnchor="middle"
                      >
                        {compactNumber(value)}
                        <title>{String(value)}</title>
                      </text>
                    </>
                  ) : (
                    <>
                      <line
                        className="gridline"
                        x1={frame.left - 5}
                        x2={frame.left}
                        y1={py}
                        y2={py}
                      />
                      <text
                        className="axis-label"
                        x={frame.left - 9}
                        y={py + 4}
                        textAnchor="end"
                      >
                        {compactNumber(value)}
                        <title>{String(value)}</title>
                      </text>
                    </>
                  )}
                </g>
              );
            });
          })}
          {y && pf.length > 1 && (
            <path
              className="frontier-curve"
              d={pf
                .map((w, i) => `${i ? "L" : "M"}${sx(w)},${sy(w)}`)
                .join(" ")}
              fill="none"
              stroke="#70e5bb"
              strokeWidth="2"
            />
          )}
          {measured.map((w) => (
            <circle
              key={w.id}
              data-candidate-id={w.id}
              className="data-point"
              tabIndex={0}
              role="button"
              aria-label={w.id}
              cx={sx(w)}
              cy={sy(w)}
              r={5}
              style={{ fill: ids.has(w.id) ? "#70e5bb" : "#8a9caa" }}
            />
          ))}
          <text
            className={`axis-label metric-label metric-${x!.source}`}
            x={frame.width / 2}
            y={frame.height + 8}
            textAnchor="middle"
          >
            {metricLabel(x!)}
          </text>
          {y && (
            <text
              className={`axis-label metric-label metric-${y.source}`}
              x={frame.left}
              y={14}
            >
              {metricLabel(y)}
            </text>
          )}
        </svg>
      </div>
    </>
  );
}

function CandidatePreview({
  point,
  snapshot,
  axes,
  onClose,
  onOpen,
  anchor,
  focusAction,
  onPointerEnter,
  onPointerLeave,
}: {
  point: ResultPoint;
  snapshot: Snapshot;
  axes: MetricAxis[];
  onClose: () => void;
  onOpen: () => void;
  anchor: Element;
  focusAction: boolean;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const card = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusAction) openButton.current?.focus({ preventScroll: true });
  }, [focusAction]);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const worker = snapshot.workers.find((w) => w.worker_id === point.id);
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = card.current!.getBoundingClientRect();
      setPosition({
        left: Math.max(
          8,
          Math.min(window.innerWidth - width - 8, rect.right + 12),
        ),
        top: Math.max(8, Math.min(window.innerHeight - height - 8, rect.top)),
      });
    };
    place();
    window.addEventListener("scroll", place, true);
    return () => window.removeEventListener("scroll", place, true);
  }, [anchor, point, axes.length]);
  return (
    <aside
      ref={card}
      role="region"
      className="candidate-preview"
      aria-label="Candidate summary"
      style={position}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onPointerEnter}
    >
      <header>
        <h3>{worker ? `Worker · ${worker.worker_id}` : "Baseline"}</h3>
        <button aria-label="Close candidate summary" onClick={onClose}>
          ×
        </button>
      </header>
      <p className="preview-description">
        {worker
          ? workerDescription(worker)
          : "Prepared baseline for this research."}
      </p>
      <p className="muted">
        {worker?.status ?? "Prepared"} ·{" "}
        {new Date(point.accepted_at).toLocaleString()}
      </p>
      <dl>
        {axes.map((axis) => (
          <div className="preview-metric" key={axis.id}>
            <dt className={`metric-label metric-${axis.source}`}>
              <small className="metric-kind">
                {axis.source === "primary" ? "Primary" : "Aux"}
              </small>
              <span>{metricLabel(axis)}</span>
            </dt>
            <dd title={display(metricValue(point, axis))}>
              {metricValue(point, axis) === undefined
                ? "Not measured"
                : compactNumber(metricValue(point, axis)!)}
            </dd>
          </div>
        ))}
      </dl>
      {worker && (
        <p className="muted">Parent: {worker.parent_worker_id ?? "baseline"}</p>
      )}
      <button ref={openButton} className="preview-open" onClick={onOpen}>
        Open {worker ? "Worker" : "baseline"} details ↗
      </button>
    </aside>
  );
}

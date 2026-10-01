import {
  duration,
  compactNumber,
  normalize,
  type ResultPoint,
} from "@/lib/model";
import { chartFrame, ChartEmpty } from "./chart-common";
import { metricValue, type MetricAxis } from "./chart-metrics";
import { useChartWidth } from "./useChartWidth";

export type ProgressAxis = "elapsed" | "count";

/** Measured values over time; with a direction, a step line tracks the best so far. */
export function ProgressChart({
  objective: o,
  points,
  createdAt,
  axis,
}: {
  objective: MetricAxis;
  points: ResultPoint[];
  createdAt: number;
  axis: ProgressAxis;
}) {
  const { ref, width } = useChartWidth();
  const frame = { ...chartFrame, width };
  const samples = points.flatMap((w, index) => {
    const value = metricValue(w, o);
    return value === undefined ? [] : [{ w, index, value }];
  });
  if (!samples.length) return <ChartEmpty />;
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
  const floor = frame.height - frame.bottom;
  const area =
    o.direction && samples.length > 1
      ? `${path} V${floor} H${px(xs[0]!)} Z`
      : null;
  return (
    <div ref={ref} className={`progress-chart series-${o.source}`}>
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
        {area && <path className="progress-area" d={area} />}
        <path className="progress-line" d={path} />
        {samples.map(({ w }, i) => (
          <circle
            data-candidate-id={w.id}
            className="data-point"
            tabIndex={0}
            role="button"
            aria-label={w.id + " " + o.key + " " + values[i]}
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
            ? points.length - 1 + " measured workers"
            : duration(maxX)}
        </text>
      </svg>
    </div>
  );
}

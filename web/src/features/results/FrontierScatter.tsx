import clsx from "clsx";
import { compactNumber, normalize, type ResultPoint } from "@/lib/model";
import { chartFrame, ChartEmpty } from "./chart-common";
import { metricLabel, metricValue, type MetricAxis } from "./chart-metrics";
import { useChartWidth } from "./useChartWidth";

/** Projection of measured points with the selected frontier highlighted. */
export function FrontierScatter({
  points,
  axes,
  frontierIds,
  showCurve,
}: {
  points: ResultPoint[];
  axes: MetricAxis[];
  frontierIds: ReadonlySet<string>;
  showCurve: boolean;
}) {
  const { ref, width } = useChartWidth();
  const frame = { ...chartFrame, width };
  const measured = points.filter((w) =>
    axes.every((a) => metricValue(w, a) !== undefined),
  );
  if (!measured.length) return <ChartEmpty />;
  const visibleFrontier = measured.filter((point) => frontierIds.has(point.id));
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
  const pf = showCurve
    ? visibleFrontier.sort((a, b) => {
        const av = metricValue(a, x!)!,
          bv = metricValue(b, x!)!;
        return av < bv ? -1 : av > bv ? 1 : 0;
      })
    : [];
  return (
    <>
      <p className="muted chart-note">
        {axes.length === 1 && "One selected metric is shown on a single axis. "}
        {showCurve &&
          y &&
          pf.length > 1 &&
          "Connecting segments guide the eye. "}
        {visibleFrontier.length < frontierIds.size &&
          "Frontier results with missing plot values appear in the list. "}
        Axes fit the results at this event.
      </p>
      <div ref={ref}>
        <svg
          className="plot frontier-plot"
          viewBox={`0 0 ${frame.width} ${frame.height + 15}`}
          role="img"
          aria-label={x!.key + (y ? " versus " + y.key : " measured results")}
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
            />
          )}
          {measured.map((w) => (
            <circle
              key={w.id}
              data-candidate-id={w.id}
              className={clsx(
                "data-point",
                frontierIds.has(w.id) ? "frontier-point" : "dominated-point",
              )}
              tabIndex={0}
              role="button"
              aria-label={w.id}
              cx={sx(w)}
              cy={sy(w)}
              r={5}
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

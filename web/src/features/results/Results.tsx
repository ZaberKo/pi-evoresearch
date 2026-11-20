import { Crown, GitCompareArrows, SlidersHorizontal } from "lucide-react";
import { useLayoutEffect, useMemo, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { Badge, Card, SectionHeading, SegmentedControl } from "@/components/ui";
import { compactNumber, display } from "@/lib/model";
import { CandidatePreview, useCandidatePreview } from "./CandidatePreview";
import { directionLabel } from "./chart-common";
import {
  metricAxes,
  metricLabel,
  metricValue,
  progressPoints,
  displayFrontier,
} from "./chart-metrics";
import { FrontierScatter } from "./FrontierScatter";
import { MetricChart, MetricSelection } from "./MetricChart";
import { ProgressChart, type ProgressAxis } from "./ProgressChart";
import "./results.css";

export function Results({
  snapshot,
  onSelect,
}: {
  snapshot: Snapshot;
  onSelect: (id: string) => void;
}) {
  const { research, workers, task, timeline } = snapshot;
  const axes = useMemo(
    () => metricAxes({ research, workers, task }),
    [research, workers, task],
  );
  const [selected, setSelected] = useState(
    () => new Set(axes.filter((a) => a.source === "primary").map((a) => a.id)),
  );
  const visible = useMemo(
    () => axes.filter((a) => selected.has(a.id)),
    [axes, selected],
  );
  const measured = useMemo(
    () => progressPoints({ research, workers, task, timeline }),
    [research, workers, task, timeline],
  );
  const rankingAxes = useMemo(
    () => visible.filter((metric) => metric.direction),
    [visible],
  );
  const pf = useMemo(
    () => displayFrontier(measured, rankingAxes),
    [measured, rankingAxes],
  );
  const frontierIds = useMemo(() => new Set(pf.map((point) => point.id)), [pf]);
  const frontierEmpty = rankingAxes.length
    ? "No result has measurements for every selected ranking metric."
    : "Select a metric with a min/max direction to rank results.";
  const [axis, setAxis] = useState<ProgressAxis>("elapsed");
  const projection = visible.slice(0, 2);
  const { preview, containerProps, close, keepOpen, scheduleClose } =
    useCandidatePreview();
  const candidate = measured.find((point) => point.id === preview?.id);
  useLayoutEffect(() => {
    if (preview && (!candidate || !preview.anchor.isConnected)) close();
  });
  return (
    <div className="results" {...containerProps}>
      {candidate && (
        <CandidatePreview
          key={candidate.id}
          point={candidate}
          snapshot={snapshot}
          axes={visible}
          onClose={close}
          anchor={preview!.anchor}
          focusAction={preview!.focusAction}
          onPointerEnter={keepOpen}
          onPointerLeave={scheduleClose}
          onOpen={() => onSelect(candidate.id)}
        />
      )}
      <section className="chart-card results-metrics card">
        <div className="results-metrics-row">
          <MetricSelection
            axes={axes}
            selected={selected}
            onChange={setSelected}
          />
          <div className="metric-legend">
            <span className="metric-label metric-primary">
              <i aria-hidden /> Primary objective
            </span>
            <span className="metric-label metric-auxiliary">
              <i aria-hidden /> Auxiliary observation
            </span>
          </div>
        </div>
        <p className="muted">
          Applies to all charts below, in the order shown: primary objectives,
          then numeric auxiliary observations. Missing values are omitted.
        </p>
      </section>
      <SectionHeading
        eyebrow="Measured results"
        title="Metric progress"
        description={
          visible.length ? (
            <>
              Points show measured results; step lines show the best value so
              far.
              {visible.some((metric) => !metric.direction) &&
                " Metrics without an optimization direction use lines connecting measurements."}
            </>
          ) : undefined
        }
        actions={
          <SegmentedControl
            label="Progress axis"
            value={axis}
            onChange={setAxis}
            options={[
              { value: "elapsed", label: "Elapsed time" },
              { value: "count", label: "Measured workers" },
            ]}
          />
        }
      />
      {!visible.length && (
        <p className="muted">
          Select metrics above to show progress and trade-offs.
        </p>
      )}
      <div className="chart-grid">
        {visible.map((o) => (
          <section className="chart-card card" key={o.id}>
            <div className="chart-heading">
              <h3 className={`metric-label metric-${o.source}`}>
                {o.source === "auxiliary" && "Aux · "}
                {metricLabel(o)}
              </h3>
              <Badge tone={o.direction ? "neutral" : "info"}>
                {directionLabel(o)}
              </Badge>
            </div>
            <p className="muted chart-description">
              {
                snapshot.task[o.source].find((a) => a.key === o.key)
                  ?.description
              }
            </p>
            <ProgressChart objective={o} points={measured} axis={axis} />
          </section>
        ))}
      </div>
      <div className="results-frontier">
        <Card
          className="chart-card"
          icon={Crown}
          title="Best measured results"
          description="Plots the first two selected metrics. Highlighted points belong to the Research Frontier."
        >
          {projection.length ? (
            <FrontierScatter
              points={measured}
              axes={projection}
              frontierIds={frontierIds}
              showCurve={
                rankingAxes.length === projection.length &&
                projection.every((metric) => metric.direction)
              }
            />
          ) : (
            <p className="muted">Select at least one metric above.</p>
          )}
        </Card>
        <Card
          className="frontier-card"
          icon={SlidersHorizontal}
          title="Research Frontier"
          description={
            rankingAxes.length
              ? `Ranked by ${rankingAxes.map(metricLabel).join(", ")}.`
              : undefined
          }
          actions={
            rankingAxes.length > 0 && (
              <Badge tone="accent">{pf.length} on frontier</Badge>
            )
          }
        >
          {pf.length ? (
            <ol className="frontier-list">
              {pf.map((w) => (
                <li key={w.id}>
                  <button type="button" data-candidate-id={w.id}>
                    <code>{w.id}</code>
                    <span className="frontier-values">
                      {visible.map((a) => {
                        const value = metricValue(w, a);
                        return (
                          <span
                            key={a.id}
                            className={`metric-${a.source}`}
                            title={`${a.key}: ${display(value)}`}
                          >
                            <small>{a.key}</small>
                            <b>
                              {value === undefined ? "—" : compactNumber(value)}
                            </b>
                          </span>
                        );
                      })}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className="muted">{frontierEmpty}</p>
          )}
        </Card>
      </div>
      <Card
        className="chart-card"
        icon={GitCompareArrows}
        title="Parallel coordinates"
      >
        {pf.length ? (
          <MetricChart
            snapshot={snapshot}
            mode="parallel"
            points={pf}
            interactive
            visibleAxes={visible}
          />
        ) : (
          <p className="muted">{frontierEmpty}</p>
        )}
      </Card>
    </div>
  );
}

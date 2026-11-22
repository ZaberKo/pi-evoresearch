import {
  ArrowUpRight,
  Crown,
  Download,
  GitCompareArrows,
  SlidersHorizontal,
} from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import {
  Badge,
  Button,
  Card,
  SectionHeading,
  SegmentedControl,
} from "@/components/ui";
import { compactNumber, display } from "@/lib/model";
import { CandidatePreview, useCandidatePreview } from "./CandidatePreview";
import { directionLabel } from "./chart-common";
import { metricLabel, metricValue, displayFrontier } from "./chart-metrics";
import { FrontierScatter } from "./FrontierScatter";
import { MetricChart, MetricSelection } from "./MetricChart";
import { ProgressChart, type ProgressAxis } from "./ProgressChart";
import { downloadResultsCsv } from "./results-csv";
import { useResultMeasurements } from "./useResultMeasurements";
import "./results.css";

export function Results({
  snapshot,
  onSelect,
}: {
  snapshot: Snapshot;
  onSelect: (id: string) => void;
}) {
  const { task } = snapshot;
  const [selected, setSelected] = useState(
    () => new Set(task.primary.map((metric) => "primary:" + metric.key)),
  );
  const { points: measured, axes } = useResultMeasurements(snapshot, selected);
  const visible = useMemo(
    () => axes.filter((a) => selected.has(a.id)),
    [axes, selected],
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
  const workers = useMemo(
    () => new Map(snapshot.workers.map((worker) => [worker.worker_id, worker])),
    [snapshot.workers],
  );
  const frontierEmpty = rankingAxes.length
    ? "No result has measurements for every selected ranking metric."
    : "Select a metric with a min/max direction to rank results.";
  const [axis, setAxis] = useState<ProgressAxis>("elapsed");
  const projection = useMemo(() => visible.slice(0, 2), [visible]);
  const exportSelected = useCallback(
    (ids: ReadonlySet<string>) =>
      downloadResultsCsv(
        measured.filter((point) => ids.has(point.id)),
        visible,
        "evoresearch-selected-results.csv",
      ),
    [measured, visible],
  );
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
          <div className="results-header-actions">
            <div className="metric-legend">
              <span className="metric-label metric-primary">
                <i aria-hidden /> Primary objective
              </span>
              <span className="metric-label metric-auxiliary">
                <i aria-hidden /> Auxiliary observation
              </span>
            </div>
            <Button
              size="sm"
              icon={Download}
              title="Export all measured results at this event"
              onClick={() => downloadResultsCsv(measured, visible)}
            >
              Export CSV
            </Button>
          </div>
        </div>
        <p className="muted">
          Applies to all charts below, in the order shown: primary objectives,
          then numeric auxiliary observations. Missing values are omitted.
        </p>
        {visible.length > 0 && (
          <p className="muted results-chart-help">
            Scroll to zoom, drag to pan, or hold <kbd>Shift</kbd> and drag to
            draw a box. In Select points, click a point to select it or hold{" "}
            <kbd>Shift</kbd> and click to add or remove it.
          </p>
        )}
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
            <ProgressChart
              objective={o}
              points={measured}
              axis={axis}
              onInteract={close}
              onExport={exportSelected}
            />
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
              onInteract={close}
              onExport={exportSelected}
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
              {pf.map((point) => {
                const worker = workers.get(point.id);
                const name = worker ? workerDescription(worker) : "Baseline";
                return (
                  <li key={point.id}>
                    <button
                      type="button"
                      aria-label={`Open details for ${name}${worker ? ` (${point.id})` : ""}`}
                      aria-describedby={`frontier-values-${point.id}`}
                      onClick={() => onSelect(point.id)}
                    >
                      <span className="frontier-item-heading">
                        <span className="frontier-item-name">{name}</span>
                        <ArrowUpRight size={14} aria-hidden />
                      </span>
                      {worker && <code>{point.id}</code>}
                      <span
                        id={`frontier-values-${point.id}`}
                        className="frontier-values"
                      >
                        {visible.map((axis) => {
                          const value = metricValue(point, axis);
                          return (
                            <span
                              key={axis.id}
                              className={`metric-${axis.source}`}
                              title={`${axis.key}: ${display(value)}`}
                            >
                              <small>{axis.key}</small>
                              <b>
                                {value === undefined
                                  ? "—"
                                  : compactNumber(value)}
                              </b>
                            </span>
                          );
                        })}
                      </span>
                    </button>
                  </li>
                );
              })}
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

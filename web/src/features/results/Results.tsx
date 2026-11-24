import {
  ArrowUpRight,
  Crown,
  Download,
  GitCompareArrows,
  SlidersHorizontal,
} from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react";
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
import { MetricSelection } from "./MetricChart";
import { ParallelCoordinates } from "./ParallelCoordinates";
import { ProgressChart, type ProgressAxis } from "./ProgressChart";
import { PlotShortcuts } from "./plot-interaction";
import { downloadResultsCsv } from "./results-csv";
import { useResultMeasurements } from "./useResultMeasurements";
import "./results.css";

export const Results = memo(function Results({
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
  const parallel = visible.length > 2;
  const workers = useMemo(
    () => new Map(snapshot.workers.map((worker) => [worker.worker_id, worker])),
    [snapshot.workers],
  );
  const frontierEmpty = rankingAxes.length
    ? "No result has values for every ranked metric."
    : "Select a metric with a min/max direction to rank results.";
  const [axis, setAxis] = useState<ProgressAxis>("elapsed");
  const [showBaseline, setShowBaseline] = useState(true);
  const exportSelected = useCallback(
    (ids: ReadonlySet<string>) =>
      downloadResultsCsv(
        measured.filter((point) => ids.has(point.id)),
        visible,
        "evoresearch-selected-results.csv",
      ),
    [measured, visible],
  );
  const {
    preview,
    stepResult,
    containerProps,
    close,
    keepOpen,
    scheduleClose,
  } = useCandidatePreview();
  const candidate =
    preview &&
    measured.find((point) => point.id === preview.resultIds[preview.index]);
  useLayoutEffect(() => {
    if (
      preview &&
      (!candidate ||
        !preview.anchor.isConnected ||
        preview.group !== preview.anchor.getAttribute("data-candidate-group"))
    )
      close();
  });
  return (
    <div className="results" {...containerProps}>
      {candidate && preview && (
        <CandidatePreview
          key={preview.resultIds[0]}
          point={candidate}
          worker={workers.get(candidate.id)}
          axes={visible}
          onClose={close}
          anchor={preview.anchor}
          anchorOffset={preview.anchorOffset}
          focusAction={preview.focusAction}
          resultIndex={preview.index}
          resultCount={preview.resultIds.length}
          onStepResult={stepResult}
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
            {visible.length > 0 && <PlotShortcuts />}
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
        <div className="results-metrics-info">
          <p className="muted">
            The Research Frontier uses every selected metric that has a min/max
            direction.
          </p>
          <div className="metric-legend">
            <span className="metric-label metric-primary">
              <i aria-hidden /> Primary objective
            </span>
            <span className="metric-label metric-auxiliary">
              <i aria-hidden /> Auxiliary observable
            </span>
          </div>
        </div>
      </section>
      <div className="results-frontier">
        <Card
          className="chart-card results-analysis-card"
          icon={parallel ? GitCompareArrows : Crown}
          title={parallel ? "Parallel coordinates" : "Best measured results"}
        >
          {parallel ? (
            <ParallelCoordinates
              key={JSON.stringify(visible.map((axis) => axis.id))}
              snapshot={snapshot}
              axes={visible}
              points={pf}
              measured={measured}
              empty={frontierEmpty}
              showBaseline={showBaseline}
              onShowBaseline={setShowBaseline}
              onInteract={close}
              onExport={exportSelected}
            />
          ) : !visible.length ? (
            <p className="muted">Select at least one metric above.</p>
          ) : (
            <FrontierScatter
              points={measured}
              axes={visible}
              frontierIds={frontierIds}
              onInteract={close}
              onExport={exportSelected}
            />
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
      <SectionHeading
        title="Metric progress"
        description={
          visible.length ? (
            <>
              Each point is a measured result; the step line traces the best
              value so far.
              {measured.some((point) => point.source === "baseline") &&
                " The rose point at the start is the baseline."}
              {visible.some((metric) => !metric.direction) &&
                " Metrics without a direction connect measurements in order."}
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
    </div>
  );
});

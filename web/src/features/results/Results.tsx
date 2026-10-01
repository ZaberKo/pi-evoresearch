import { Crown, GitCompareArrows, SlidersHorizontal } from "lucide-react";
import { useLayoutEffect, useMemo, useState } from "react";
import type { Snapshot } from "@evo/protocol";
import { Badge, Card, SectionHeading, SegmentedControl } from "@/components/ui";
import { compactNumber, display, frontier, resultPoints } from "@/lib/model";
import { CandidatePreview, useCandidatePreview } from "./CandidatePreview";
import { directionLabel } from "./chart-common";
import { metricAxes, metricLabel, metricValue } from "./chart-metrics";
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
  const axes = useMemo(() => metricAxes(snapshot), [snapshot]);
  const [selected, setSelected] = useState(
    () => new Set(axes.filter((a) => a.source === "primary").map((a) => a.id)),
  );
  const visible = axes.filter((a) => selected.has(a.id));
  const measured = resultPoints(snapshot);
  const pf = frontier(measured, snapshot.task.primary);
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
            <ProgressChart
              objective={o}
              points={measured}
              createdAt={snapshot.research.created_at}
              axis={axis}
            />
          </section>
        ))}
      </div>
      <div className="results-frontier">
        <Card
          className="chart-card"
          icon={Crown}
          title="Best measured candidates"
          description="Plot: first two checked metrics and their frontier. Research PF: all primary objectives, listed alongside and in parallel coordinates below."
          actions={<Badge tone="accent">{pf.length} research PF</Badge>}
        >
          {projection.length ? (
            <FrontierScatter points={measured} axes={projection} />
          ) : (
            <p className="muted">Select at least one metric above.</p>
          )}
        </Card>
        <Card
          className="frontier-card"
          icon={SlidersHorizontal}
          title="Research frontier"
          description="Candidates no other result beats on every primary objective."
        >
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
        </Card>
      </div>
      <Card
        className="chart-card"
        icon={GitCompareArrows}
        title="Parallel coordinates"
      >
        <MetricChart
          snapshot={snapshot}
          mode="parallel"
          points={pf}
          interactive
          visibleAxes={visible}
        />
      </Card>
    </div>
  );
}

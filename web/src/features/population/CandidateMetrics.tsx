import { useMemo } from "react";
import type { Snapshot, Worker } from "@evo/protocol";
import { resultPoints } from "@/lib/model";
import { MetricChart } from "@/features/results/MetricChart";
import { metricAxes } from "@/features/results/chart-metrics";
import { DetailSection } from "./DetailPanel";
import { MetricValues } from "./MetricValues";

export interface CandidateMetricSelection {
  selected: ReadonlySet<string> | null;
  onChange: (selected: Set<string>) => void;
}

/** Selection belongs to Population, so changing candidates keeps the same axes. */
export function CandidateMetrics({
  snapshot,
  worker,
  selection,
}: {
  snapshot: Snapshot;
  worker?: Worker;
  selection: CandidateMetricSelection;
}) {
  const { research, workers, task } = snapshot;
  const { measured, axes } = useMemo(() => {
    const population = { research, workers, task };
    const measured = resultPoints(population);
    return { measured, axes: metricAxes(population, { points: measured }) };
  }, [research, workers, task]);
  const selected =
    selection.selected ??
    new Set(
      axes.filter((axis) => axis.source === "primary").map((axis) => axis.id),
    );
  const result = worker ? worker.result! : snapshot.research.baseline.result;
  const point = worker
    ? measured.find((point) => point.worker_id === worker.worker_id)
    : measured[0];
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selection.onChange(next);
  };
  return (
    <>
      <p className="muted metric-selection-hint">
        Select metric rows to include them in the radar chart.
      </p>
      <MetricValues
        task={snapshot.task}
        result={result}
        axes={axes}
        selected={selected}
        onToggle={toggle}
      />
      <DetailSection title="Radar chart">
        <MetricChart
          key={worker?.worker_id ?? "baseline"}
          snapshot={snapshot}
          axes={axes}
          measured={measured}
          point={point}
          visibleAxes={axes.filter((axis) => selected.has(axis.id))}
        />
      </DetailSection>
    </>
  );
}

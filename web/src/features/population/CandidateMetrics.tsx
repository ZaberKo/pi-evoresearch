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
  const axes = useMemo(() => metricAxes(snapshot), [snapshot]);
  const selected =
    selection.selected ??
    new Set(
      axes.filter((axis) => axis.source === "primary").map((axis) => axis.id),
    );
  const result = worker ? worker.result! : snapshot.research.baseline.result;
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
          mode="radar"
          {...(worker ? { worker } : { point: resultPoints(snapshot)[0]! })}
          visibleAxes={axes.filter((axis) => selected.has(axis.id))}
        />
      </DetailSection>
    </>
  );
}

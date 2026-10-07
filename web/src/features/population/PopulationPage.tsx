import { Sparkles, X } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import { Button, SectionHeading } from "@/components/ui";
import { BaselineDetail } from "./BaselineDetail";
import { Population } from "./Population";
import { WorkerDetail } from "./WorkerDetail";
import "./population.css";

export function PopulationPage({
  snapshot,
  selected,
  readonly,
  historical,
  pendingCount,
  onDismissPending,
  onSelect,
  onContinue,
  onOpenAgent,
  selectedMetrics,
  onMetricsChange,
}: {
  snapshot: Snapshot;
  selected: string | null;
  readonly: boolean;
  historical: boolean;
  pendingCount: number;
  onDismissPending: () => void;
  onSelect: (id: string | null) => void;
  onContinue: (workerId: string) => void;
  onOpenAgent: (target: string) => void;
  selectedMetrics: ReadonlySet<string> | null;
  onMetricsChange: (selected: Set<string>) => void;
}) {
  const worker = snapshot.workers.find((w) => w.worker_id === selected);
  const metrics = { selected: selectedMetrics, onChange: onMetricsChange };
  return (
    <>
      <SectionHeading
        eyebrow="Code ancestry"
        title="Population"
        description="Every Worker branches from the baseline or an earlier Worker. Select a Worker or the baseline to inspect its results."
        actions={
          pendingCount > 0 && (
            <Button
              size="sm"
              icon={Sparkles}
              trailingIcon={X}
              onClick={onDismissPending}
            >
              {pendingCount} new workers · dismiss
            </Button>
          )
        }
      />
      <Population snapshot={snapshot} selected={selected} onSelect={onSelect} />
      {selected === "baseline" && (
        <BaselineDetail
          snapshot={snapshot}
          metrics={metrics}
          onClose={() => onSelect(null)}
        />
      )}
      {worker && (
        <WorkerDetail
          key={worker.worker_id}
          worker={worker}
          snapshot={snapshot}
          onClose={() => onSelect(null)}
          onContinue={() => onContinue(worker.worker_id)}
          readonly={readonly}
          historical={historical}
          onOpenAgent={onOpenAgent}
          metrics={metrics}
        />
      )}
    </>
  );
}

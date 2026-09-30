import clsx from "clsx";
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
  pendingCount,
  onDismissPending,
  onSelect,
  onContinue,
  onOpenAgent,
}: {
  snapshot: Snapshot;
  selected: string | null;
  readonly: boolean;
  pendingCount: number;
  onDismissPending: () => void;
  onSelect: (id: string | null) => void;
  onContinue: (workerId: string) => void;
  onOpenAgent: (target: string) => void;
}) {
  const worker = snapshot.workers.find((w) => w.worker_id === selected);
  const detail = Boolean(worker) || selected === "baseline";
  return (
    <>
      <SectionHeading
        eyebrow="Candidate ancestry"
        title="Population"
        description="Every Worker branches from the baseline or an earlier Worker. Select a candidate to inspect its evidence."
        actions={
          pendingCount > 0 && (
            <Button
              size="sm"
              icon={Sparkles}
              trailingIcon={X}
              onClick={onDismissPending}
            >
              {pendingCount} new candidates · dismiss
            </Button>
          )
        }
      />
      <div className={clsx("population-layout", detail && "with-detail")}>
        <Population
          snapshot={snapshot}
          selected={selected}
          onSelect={onSelect}
        />
        {selected === "baseline" && (
          <BaselineDetail snapshot={snapshot} onClose={() => onSelect(null)} />
        )}
        {worker && (
          <WorkerDetail
            worker={worker}
            snapshot={snapshot}
            onClose={() => onSelect(null)}
            onContinue={() => onContinue(worker.worker_id)}
            readonly={readonly}
            onOpenAgent={onOpenAgent}
          />
        )}
      </div>
    </>
  );
}

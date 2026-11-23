import type { Snapshot } from "@evo/protocol";
import { DetailPanel } from "./DetailPanel";
import {
  CandidateMetrics,
  type CandidateMetricSelection,
} from "./CandidateMetrics";

export function BaselineDetail({
  snapshot,
  onClose,
  metrics,
}: {
  snapshot: Snapshot;
  onClose: () => void;
  metrics: CandidateMetricSelection;
}) {
  const baseline = snapshot.research.baseline;
  return (
    <DetailPanel
      eyebrow="Baseline details"
      title="Baseline"
      meta={<code className="id-chip">{snapshot.task.base_branch}</code>}
      description="The starting code, measured during preparation. Every Worker is compared against it."
      onClose={onClose}
    >
      <dl className="identity kv">
        <div>
          <dt>Commit</dt>
          <dd>
            <code>{baseline.commit}</code>
          </dd>
        </div>
        <div>
          <dt>Runs</dt>
          <dd>
            {baseline.result.selected_runs.map((n) => "run-" + n).join(", ")}
          </dd>
        </div>
        <div>
          <dt>Directory</dt>
          <dd>
            <code>{baseline.directory}</code>
          </dd>
        </div>
      </dl>
      <CandidateMetrics snapshot={snapshot} selection={metrics} />
    </DetailPanel>
  );
}

import type { Snapshot } from "@evo/protocol";
import { MetricDirection } from "@/components/ui";
import { display, resultPoints } from "@/lib/model";
import { MetricChart } from "@/features/results/MetricChart";
import { DetailPanel, DetailSection } from "./DetailPanel";

export function BaselineDetail({
  snapshot,
  onClose,
}: {
  snapshot: Snapshot;
  onClose: () => void;
}) {
  const baseline = snapshot.research.baseline;
  return (
    <DetailPanel
      eyebrow="Baseline details"
      title="Baseline"
      meta={<code className="id-chip">{snapshot.task.base_branch}</code>}
      description="Measured during preparation. Does not consume a Worker or proposal."
      onClose={onClose}
    >
      <MetricChart
        snapshot={snapshot}
        mode="radar"
        point={resultPoints(snapshot)[0]!}
      />
      <DetailSection title="Primary objectives">
        <dl className="kv metric-list">
          {snapshot.task.primary.map((objective) => (
            <div key={objective.key}>
              <dt>
                {objective.key}{" "}
                <MetricDirection direction={objective.direction} />
              </dt>
              <dd className="tabular">
                {display(baseline.result.primary[objective.key])}
              </dd>
            </div>
          ))}
        </dl>
      </DetailSection>
      <DetailSection title="Auxiliary observables">
        <dl className="kv metric-list">
          {snapshot.task.auxiliary.map((observation) => (
            <div key={observation.key}>
              <dt>
                {observation.key}{" "}
                <MetricDirection direction={observation.direction} />
              </dt>
              <dd>
                <pre>
                  {display(
                    Object.hasOwn(baseline.result.auxiliary, observation.key)
                      ? baseline.result.auxiliary[observation.key]
                      : undefined,
                  )}
                </pre>
              </dd>
            </div>
          ))}
        </dl>
      </DetailSection>
      <DetailSection title="Recorded evidence">
        <dl className="kv">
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
      </DetailSection>
    </DetailPanel>
  );
}

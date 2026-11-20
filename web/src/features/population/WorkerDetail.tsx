import { GitBranchPlus, MessagesSquare } from "lucide-react";
import { useState } from "react";
import type { Snapshot, Worker } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "@evo/domain/research";
import { Button, EmptyState, Notice, StatusBadge } from "@/components/ui";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import { workerState } from "@/lib/status";
import { Artifact } from "./Artifact";
import { DetailPanel } from "./DetailPanel";
import { RunTimeSummary } from "./RunTimeSummary";
import { RunList } from "./RunList";
import {
  CandidateMetrics,
  type CandidateMetricSelection,
} from "./CandidateMetrics";

const sections = {
  metrics: "Metrics",
  assignment: "Assignment",
  report: "Report",
  result: "Result",
  runs: "Runs",
} as const;
type Section = keyof typeof sections;

export function WorkerDetail({
  worker,
  snapshot,
  onClose,
  onContinue,
  readonly,
  historical,
  onOpenAgent,
  metrics,
}: {
  worker: Worker;
  snapshot: Snapshot;
  onClose: () => void;
  onContinue: () => void;
  readonly: boolean;
  historical: boolean;
  onOpenAgent: (target: string) => void;
  metrics: CandidateMetricSelection;
}) {
  const [section, setSection] = useState<Section>("metrics");
  const evaluations = snapshot.evaluations.filter(
    (e) => e.worker_id === worker.worker_id,
  );
  const state = workerState(snapshot, worker);
  return (
    <DetailPanel
      eyebrow="Worker details"
      title={workerDescription(worker)}
      meta={
        <>
          <code className="id-chip">{worker.worker_id}</code>
          <StatusBadge status={state.status} label={state.label} />
        </>
      }
      onClose={onClose}
      context={
        <dl className="candidate-identity">
          <div>
            <dt>Code parent</dt>
            <dd>{worker.parent_worker_id ?? "Baseline"}</dd>
          </div>
          <div>
            <dt>Parent commit</dt>
            <dd>
              <code title={worker.parent_commit}>{worker.parent_commit}</code>
            </dd>
          </div>
          <div>
            <dt>Final commit</dt>
            <dd>
              <code title={worker.final_commit ?? undefined}>
                {worker.final_commit ?? "Not delivered"}
              </code>
            </dd>
          </div>
        </dl>
      }
      tabs={
        <div className="detail-tabs" role="group" aria-label="Worker sections">
          {(Object.keys(sections) as Section[]).map((tab) => (
            <button
              type="button"
              key={tab}
              className={section === tab ? "active" : ""}
              aria-pressed={section === tab}
              onClick={() => setSection(tab)}
            >
              {sections[tab]}
            </button>
          ))}
        </div>
      }
      footer={
        <>
          <Button
            size="sm"
            icon={MessagesSquare}
            onClick={() => onOpenAgent(worker.worker_id)}
          >
            View Worker conversation
          </Button>
          <Button
            variant="primary"
            block
            icon={GitBranchPlus}
            disabled={readonly || !canAcceptResearcherInput(snapshot.research)}
            onClick={onContinue}
          >
            Suggest continuing from here
          </Button>
          <span className="muted">Researcher decides the next assignment.</span>
        </>
      }
    >
      {worker.cancellation && (
        <Notice>
          Cancellation requested by Researcher: {worker.cancellation.reason}
        </Notice>
      )}
      {worker.last_error?.message && (
        <Notice tone="danger">{worker.last_error.message}</Notice>
      )}
      {section === "metrics" &&
        (worker.result ? (
          <CandidateMetrics
            snapshot={snapshot}
            worker={worker}
            selection={metrics}
          />
        ) : (
          <EmptyState compact title="No result at this point." />
        ))}
      {section === "result" &&
        (worker.result ? (
          <>
            <RunTimeSummary
              runs={evaluations}
              selectedRuns={worker.result.selected_runs}
            />
            <Artifact
              workerId={worker.worker_id}
              kind="result"
              seq={snapshot.timeline_event ?? snapshot.as_of_seq}
              timeline={snapshot.timeline_event !== undefined}
            />
          </>
        ) : (
          <EmptyState compact title="No result at this point." />
        ))}
      {section === "assignment" && (
        <MarkdownDocument content={worker.assignment.content} highlightJson />
      )}
      {section === "report" &&
        (worker.report ? (
          <Artifact
            workerId={worker.worker_id}
            kind="report"
            seq={snapshot.timeline_event ?? snapshot.as_of_seq}
            timeline={snapshot.timeline_event !== undefined}
          />
        ) : (
          <EmptyState compact title="No report at this point." />
        ))}
      {section === "runs" && (
        <RunList
          runs={evaluations}
          historical={historical}
          stopped={isResearchStopped(snapshot.research)}
          selectedRuns={worker.result?.selected_runs ?? []}
          seq={snapshot.timeline_event ?? snapshot.as_of_seq}
          timeline={snapshot.timeline_event !== undefined}
        />
      )}
    </DetailPanel>
  );
}

import clsx from "clsx";
import { GitBranchPlus, MessagesSquare, ScrollText } from "lucide-react";
import { useEffect, useState } from "react";
import type { Snapshot, Worker } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import { Button, EmptyState, Notice, StatusBadge } from "@/components/ui";
import { workerState } from "@/lib/status";
import { Artifact } from "./Artifact";
import { DetailPanel, DetailSection } from "./DetailPanel";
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
  onOpenAgent,
  metrics,
}: {
  worker: Worker;
  snapshot: Snapshot;
  onClose: () => void;
  onContinue: () => void;
  readonly: boolean;
  onOpenAgent: (target: string) => void;
  metrics: CandidateMetricSelection;
}) {
  const [section, setSection] = useState<Section>("metrics");
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const evaluations = snapshot.evaluations.filter(
    (e) => e.worker_id === worker.worker_id,
  );
  const currentRun =
    evaluations.find((e) => e.evaluation_id === selectedRun) ??
    evaluations.at(-1);
  useEffect(() => {
    setSection("metrics");
    setSelectedRun(null);
  }, [worker.worker_id]);
  const state = workerState(snapshot, worker);
  return (
    <DetailPanel
      eyebrow="Candidate details"
      title={workerDescription(worker)}
      meta={
        <>
          <code className="id-chip">{worker.worker_id}</code>
          <StatusBadge status={state.status} label={state.label} />
        </>
      }
      onClose={onClose}
      tabs={
        <div
          className="detail-tabs"
          role="group"
          aria-label="Candidate sections"
        >
          {(Object.keys(sections) as Section[])
            .filter((tab) => tab !== "result" || worker.result !== null)
            .map((tab) => (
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
            disabled={readonly}
            onClick={onContinue}
          >
            Suggest continuing from here
          </Button>
          <span className="muted">Researcher decides the next assignment.</span>
        </>
      }
    >
      <dl className="identity kv">
        <div>
          <dt>Code parent</dt>
          <dd>{worker.parent_worker_id ?? "Baseline"}</dd>
        </div>
        <div>
          <dt>Parent commit</dt>
          <dd>
            <code>{worker.parent_commit}</code>
          </dd>
        </div>
        <div>
          <dt>Current evidence</dt>
          <dd>
            <code>
              {worker.final_commit ??
                worker.candidate_commit ??
                "Not committed"}
            </code>
          </dd>
        </div>
      </dl>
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
          <EmptyState compact title="Not measured">
            Implementation review is not an experiment result.
          </EmptyState>
        ))}
      {(section === "assignment" ||
        section === "report" ||
        section === "result") && (
        <Artifact
          key={worker.worker_id + ":" + section}
          workerId={worker.worker_id}
          kind={section}
          seq={snapshot.as_of_seq}
        />
      )}
      {section === "runs" && (
        <>
          <div className="run-list">
            {evaluations.map((e) => {
              const current = currentRun?.evaluation_id === e.evaluation_id;
              return (
                <article
                  className={clsx("run-card", current && "active")}
                  key={e.evaluation_id}
                >
                  <header>
                    <h3>run-{String(e.run_number)}</h3>
                    <StatusBadge status={e.status} />
                  </header>
                  <code className="run-commit" title={e.candidate_commit}>
                    Code: {e.candidate_commit}
                  </code>
                  <pre>{e.command}</pre>
                  <p className="muted run-directory">{e.output_directory}</p>
                  {e.error && <p className="run-error">{e.error}</p>}
                  <Button
                    size="sm"
                    variant={current ? "primary" : "default"}
                    icon={ScrollText}
                    aria-pressed={current}
                    onClick={() => setSelectedRun(e.evaluation_id)}
                  >
                    View run-{String(e.run_number)} log
                  </Button>
                </article>
              );
            })}
          </div>
          {currentRun ? (
            <DetailSection
              title={`run-${String(currentRun.run_number)} execution log`}
            >
              <Artifact
                key={currentRun.evaluation_id}
                workerId={worker.worker_id}
                kind="log"
                seq={snapshot.as_of_seq}
                evaluationId={currentRun.evaluation_id}
              />
            </DetailSection>
          ) : (
            <EmptyState compact title="No execution at this point." />
          )}
        </>
      )}
    </DetailPanel>
  );
}

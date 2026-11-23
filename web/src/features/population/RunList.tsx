import { useState } from "react";
import type { Evaluation } from "@evo/protocol";
import {
  Badge,
  DisclosureSummary,
  EmptyState,
  StatusBadge,
} from "@/components/ui";
import { duration } from "@/lib/model";
import { runDuration } from "@/lib/run-time";
import type { RecordedFrame } from "@/lib/recorded-frame";
import { Artifact } from "./Artifact";

function RunCard({
  run,
  logFrame,
  stopped,
  selected,
}: {
  run: Evaluation;
  logFrame?: RecordedFrame;
  stopped: boolean;
  selected: boolean;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const elapsed = runDuration(run);
  return (
    <article className="run-card" aria-label={`run-${run.run_number}`}>
      <header>
        <h3>run-{run.run_number}</h3>
        <div className="run-badges">
          {selected && <Badge tone="accent">Selected</Badge>}
          <StatusBadge status={run.status} />
        </div>
      </header>
      <dl className="run-facts">
        <div>
          <dt title="Includes startup; excludes queue time and output saving.">
            Duration
          </dt>
          <dd>
            {elapsed === null
              ? run.status === "starting" || run.status === "running"
                ? "In progress"
                : "Not recorded"
              : duration(elapsed)}
          </dd>
        </div>
        <div>
          <dt>Code commit</dt>
          <dd>
            <code title={run.code_commit}>{run.code_commit}</code>
          </dd>
        </div>
        <div>
          <dt>Output commit</dt>
          <dd>
            <code title={run.output_commit ?? undefined}>
              {run.output_commit ?? "Not saved"}
            </code>
          </dd>
        </div>
      </dl>
      <pre>{run.command}</pre>
      <p className="muted run-directory">{run.output_directory}</p>
      {run.error && <p className="run-error">{run.error}</p>}
      {run.archive_error && (
        <p className="run-error">Output saving: {run.archive_error}</p>
      )}
      <details
        className="run-log disclosure"
        onToggle={(event) => setLogOpen(event.currentTarget.open)}
      >
        <DisclosureSummary>Execution log</DisclosureSummary>
        {logOpen && (
          <Artifact
            workerId={run.worker_id}
            kind="log"
            frame={logFrame}
            refresh={
              !logFrame &&
              !stopped &&
              ["starting", "running"].includes(run.status)
            }
            evaluationId={run.evaluation_id}
          />
        )}
      </details>
    </article>
  );
}

export function RunList({
  runs,
  selectedRuns,
  logFrame,
  stopped,
}: {
  runs: Evaluation[];
  selectedRuns: number[];
  logFrame?: RecordedFrame;
  stopped: boolean;
}) {
  if (!runs.length)
    return <EmptyState compact title="No execution at this point." />;
  return (
    <div className="run-list">
      {[...runs]
        .sort((a, b) => a.run_number - b.run_number)
        .map((run) => (
          <RunCard
            key={run.evaluation_id}
            run={run}
            logFrame={logFrame}
            stopped={stopped}
            selected={selectedRuns.includes(run.run_number)}
          />
        ))}
    </div>
  );
}

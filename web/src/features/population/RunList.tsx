import { useState } from "react";
import type { Evaluation } from "@evo/protocol";
import { Badge, EmptyState, StatusBadge } from "@/components/ui";
import { duration } from "@/lib/model";
import { runDuration } from "@/lib/run-time";
import { Artifact } from "./Artifact";

function RunCard({
  run,
  seq,
  timeline,
  historical,
  stopped,
  selected,
}: {
  run: Evaluation;
  seq: number;
  timeline: boolean;
  historical: boolean;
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
        className="run-log"
        onToggle={(event) => setLogOpen(event.currentTarget.open)}
      >
        <summary>Execution log</summary>
        {logOpen && (
          <Artifact
            workerId={run.worker_id}
            kind="log"
            seq={historical ? seq : undefined}
            timeline={timeline}
            refresh={
              !historical &&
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
  seq,
  timeline,
  historical,
  stopped,
}: {
  runs: Evaluation[];
  selectedRuns: number[];
  seq: number;
  timeline: boolean;
  historical: boolean;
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
            seq={seq}
            timeline={timeline}
            historical={historical}
            stopped={stopped}
            selected={selectedRuns.includes(run.run_number)}
          />
        ))}
    </div>
  );
}

import { isReviewActive } from "@evo/domain/review";
import { ArrowUpRight, FlaskConical, ShieldCheck, Users } from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  SectionHeading,
  StatusBadge,
  StatusDot,
} from "@/components/ui";
import { terminal } from "@/lib/model";
import { workerState } from "@/lib/status";
import "./activity.css";

export function Activity({
  snapshot,
  onOpenAgent,
}: {
  snapshot: Snapshot;
  onOpenAgent: (target: string) => void;
}) {
  const active = snapshot.workers.filter((w) => !terminal.has(w.status));
  const reviewing = snapshot.workers.filter((w) => w.status === "reviewing");
  const reviewsInProgress = reviewing.filter(
    (w) =>
      !snapshot.reviews.some(
        (r) => r.worker_id === w.worker_id && isReviewActive(r),
      ),
  );
  return (
    <section>
      <SectionHeading
        eyebrow="Execution"
        title="Activity"
        description="Workers, experiments and reviews at the displayed event. Subagents appear in their owning role’s conversation."
      />
      <div className="activity-grid">
        <Card
          className="chart-card activity-active"
          icon={Users}
          title="Active Workers"
          actions={<Badge>{active.length}</Badge>}
        >
          {active.map((w) => {
            const state = workerState(snapshot, w);
            return (
              <div className="activity-row" key={w.worker_id}>
                <div>
                  <strong>{workerDescription(w)}</strong>
                  <code>{w.worker_id}</code>
                </div>
                <StatusBadge status={state.status} label={state.label} />
              </div>
            );
          })}
          {!active.length && (
            <EmptyState compact icon={Users} title="No active workers." />
          )}
        </Card>
        <Card
          className="chart-card"
          icon={FlaskConical}
          title="Experiment executions"
          actions={<Badge>{snapshot.evaluations.length}</Badge>}
        >
          <div className="timeline">
            {[...snapshot.evaluations].reverse().map((e) => (
              <details className="review timeline-item" key={e.evaluation_id}>
                <summary>
                  <StatusDot status={e.status} />
                  <span className="timeline-title">
                    Worker {e.worker_id} · run-{String(e.run_number)} ·{" "}
                    {e.status}
                  </span>
                  <time className="muted">
                    {new Date(e.created_at).toLocaleTimeString()}
                  </time>
                </summary>
                <div className="timeline-body">
                  <p className="muted">
                    {new Date(e.created_at).toLocaleString()} · full experiment
                  </p>
                  <code>Execution {e.evaluation_id}</code>
                  <code>Code commit {e.code_commit}</code>
                  {e.output_commit && (
                    <code>Output commit {e.output_commit}</code>
                  )}
                  <pre>{e.command}</pre>
                  <p className="muted mono">{e.output_directory}</p>
                  {e.error && <p className="timeline-error">{e.error}</p>}
                  {e.archive_error && (
                    <p className="timeline-error">
                      Output saving: {e.archive_error}
                    </p>
                  )}
                </div>
              </details>
            ))}
          </div>
          {!snapshot.evaluations.length && (
            <EmptyState
              compact
              icon={FlaskConical}
              title="No experiments started."
            />
          )}
        </Card>
        <Card
          className="chart-card"
          icon={ShieldCheck}
          title="Implementation reviews"
          description="Review history for Workers in this research; these are not previous research runs."
          actions={
            <Badge>{snapshot.reviews.length + reviewsInProgress.length}</Badge>
          }
        >
          <div className="timeline">
            {reviewsInProgress.map((w) => (
              <div className="activity-row" key={"active:" + w.worker_id}>
                <div>
                  <strong>Reviewer · in progress</strong>
                  <code>Worker {w.worker_id}</code>
                </div>
                <Button
                  size="sm"
                  trailingIcon={ArrowUpRight}
                  onClick={() => onOpenAgent(`reviewer:${w.worker_id}`)}
                >
                  View Reviewer
                </Button>
              </div>
            ))}
            {[...snapshot.reviews].reverse().map((r) => (
              <details className="review timeline-item" key={r.review_id}>
                <summary>
                  <StatusDot
                    status={
                      r.status === "completed" && r.decision === "approved"
                        ? "approved"
                        : r.status
                    }
                  />
                  <span className="timeline-title">
                    Worker {r.worker_id} · {r.status}
                  </span>
                  <time className="muted">
                    {new Date(r.created_at).toLocaleString()}
                  </time>
                </summary>
                <div className="timeline-body">
                  <p>
                    {
                      snapshot.workers.find((w) => w.worker_id === r.worker_id)
                        ?.description
                    }
                  </p>
                  <code>
                    Reviewer {r.reviewer_id} · {r.decision ?? "pending"}
                  </code>
                  <code>Reviewed commit {r.reviewed_commit}</code>
                  <Button
                    size="sm"
                    trailingIcon={ArrowUpRight}
                    onClick={() => onOpenAgent(`review:${r.review_id}`)}
                  >
                    View Reviewer conversation and feedback
                  </Button>
                </div>
              </details>
            ))}
          </div>
          {!reviewing.length && !snapshot.reviews.length && (
            <EmptyState
              compact
              icon={ShieldCheck}
              title="No implementation reviews recorded."
            />
          )}
        </Card>
      </div>
    </section>
  );
}

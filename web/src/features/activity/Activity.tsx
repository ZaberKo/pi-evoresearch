import { isReviewActive } from "@evo/domain/review";
import { useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  ShieldCheck,
  Users,
} from "lucide-react";
import type { Snapshot } from "@evo/protocol";
import { workerDescription } from "@evo/domain/worker";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  IconButton,
  SectionHeading,
  StatusBadge,
  StatusDot,
} from "@/components/ui";
import { terminal } from "@/lib/model";
import { workerState } from "@/lib/status";
import "./activity.css";

const pageSize = 50;

function ActivityList<T>({
  label,
  items,
  render,
}: {
  label: string;
  items: T[];
  render: (item: T) => ReactNode;
}) {
  const [requestedPage, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(items.length / pageSize) - 1);
  const page = Math.min(requestedPage, lastPage);
  if (requestedPage !== page) setPage(page);
  const start = page * pageSize;
  const end = Math.min(items.length, start + pageSize);
  return (
    <>
      {lastPage > 0 && (
        <nav className="activity-pages" aria-label={`${label} pages`}>
          <span>
            {start + 1}–{end} of {items.length}
          </span>
          <IconButton
            icon={ChevronLeft}
            size="sm"
            label={`Previous ${label.toLowerCase()} page`}
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          />
          <IconButton
            icon={ChevronRight}
            size="sm"
            label={`Next ${label.toLowerCase()} page`}
            disabled={page === lastPage}
            onClick={() => setPage(page + 1)}
          />
        </nav>
      )}
      <div className="timeline" key={page}>
        {items.slice(start, end).map(render)}
      </div>
    </>
  );
}

export function Activity({
  snapshot,
  onOpenAgent,
}: {
  snapshot: Snapshot;
  onOpenAgent: (target: string) => void;
}) {
  const active = snapshot.workers.filter((w) => !terminal.has(w.status));
  const workers = new Map(
    snapshot.workers.map((worker) => [worker.worker_id, worker]),
  );
  const activeReviews = new Set(
    snapshot.reviews.filter(isReviewActive).map(({ worker_id }) => worker_id),
  );
  const reviewsInProgress = active.filter(
    (w) => w.status === "reviewing" && !activeReviews.has(w.worker_id),
  );
  const reviewRows = [
    ...reviewsInProgress.map((worker) => ({ worker })),
    ...[...snapshot.reviews].reverse().map((review) => ({ review })),
  ];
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
          <ActivityList
            label="Experiment executions"
            items={[...snapshot.evaluations].reverse()}
            render={(e) => (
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
            )}
          />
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
          actions={<Badge>{reviewRows.length}</Badge>}
        >
          <ActivityList
            label="Implementation reviews"
            items={reviewRows}
            render={(item) => {
              if ("worker" in item) {
                const w = item.worker;
                return (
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
                );
              }
              const r = item.review;
              return (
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
                    <p>{workers.get(r.worker_id)?.description}</p>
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
              );
            }}
          />
          {!reviewRows.length && (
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

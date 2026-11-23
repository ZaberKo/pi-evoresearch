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
import { reviewDecision } from "@/features/agents/delegation";
import { terminal } from "@/lib/model";
import { workerState } from "@/lib/status";
import "./activity.css";

const pageSize = 15;

/** Time of day for today's records; otherwise the date as well. */
function When({ at }: { at: number }) {
  const date = new Date(at);
  const today = date.toDateString() === new Date().toDateString();
  return (
    <time
      className="muted"
      dateTime={date.toISOString()}
      title={date.toLocaleString()}
    >
      {today
        ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : date.toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
    </time>
  );
}

function TimelineTitle({ title, meta }: { title: ReactNode; meta: ReactNode }) {
  return (
    <span className="timeline-title">
      <strong>{title}</strong>
      <span className="timeline-meta">{meta}</span>
    </span>
  );
}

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
        description="Active Workers, plus every experiment run and review, newest first."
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
            <EmptyState compact icon={Users} title="No active Workers" />
          )}
        </Card>
        <Card
          className="chart-card"
          icon={FlaskConical}
          title="Experiment runs"
          actions={<Badge>{snapshot.evaluations.length}</Badge>}
        >
          <ActivityList
            label="Experiment runs"
            items={[...snapshot.evaluations].reverse()}
            render={(e) => (
              <details className="review timeline-item" key={e.evaluation_id}>
                <summary>
                  <StatusDot status={e.status} />
                  <TimelineTitle
                    title={workers.get(e.worker_id)?.description || e.worker_id}
                    meta={`${e.worker_id} · run-${e.run_number} · ${e.status}`}
                  />
                  <When at={e.created_at} />
                </summary>
                <div className="timeline-body">
                  <code>Run ID {e.evaluation_id}</code>
                  <code>Code commit {e.code_commit}</code>
                  {e.output_commit && (
                    <code>Output commit {e.output_commit}</code>
                  )}
                  <pre>{e.command}</pre>
                  <p className="muted mono">{e.output_directory}</p>
                  {e.error && <p className="timeline-error">{e.error}</p>}
                  {e.archive_error && (
                    <p className="timeline-error">
                      Saving output failed: {e.archive_error}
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
              title="No experiment runs yet"
            />
          )}
        </Card>
        <Card
          className="chart-card"
          icon={ShieldCheck}
          title="Reviews"
          actions={<Badge>{reviewRows.length}</Badge>}
        >
          <ActivityList
            label="Reviews"
            items={reviewRows}
            render={(item) => {
              if ("worker" in item) {
                const w = item.worker;
                return (
                  <div className="activity-row" key={"active:" + w.worker_id}>
                    <div>
                      <strong>{workerDescription(w)}</strong>
                      <code>{w.worker_id} · review in progress</code>
                    </div>
                    <Button
                      size="sm"
                      trailingIcon={ArrowUpRight}
                      onClick={() => onOpenAgent(`reviewer:${w.worker_id}`)}
                    >
                      Open Reviewer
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
                    <TimelineTitle
                      title={
                        workers.get(r.worker_id)?.description || r.worker_id
                      }
                      meta={`${r.worker_id} · ${reviewDecision(r)}`}
                    />
                    <When at={r.created_at} />
                  </summary>
                  <div className="timeline-body">
                    <code>Reviewer {r.reviewer_id}</code>
                    <code>Reviewed commit {r.reviewed_commit}</code>
                    <Button
                      size="sm"
                      trailingIcon={ArrowUpRight}
                      onClick={() => onOpenAgent(`review:${r.review_id}`)}
                    >
                      Open review
                    </Button>
                  </div>
                </details>
              );
            }}
          />
          {!reviewRows.length && (
            <EmptyState compact icon={ShieldCheck} title="No reviews yet" />
          )}
        </Card>
      </div>
    </section>
  );
}

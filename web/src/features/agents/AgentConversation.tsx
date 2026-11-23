import { isReviewActive } from "@evo/domain/review";
import { ArrowUpRight, History, MessageSquareText, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Snapshot } from "@evo/protocol";
import type { AgentNode } from "@evo/ui/agents";
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "@evo/domain/research";
import { MarkdownDocument } from "@/components/MarkdownDocument";
import {
  Badge,
  Button,
  DisclosureSummary,
  IconButton,
  Notice,
  Select,
  StatusBadge,
} from "@/components/ui";
import { SessionLog } from "@/features/session/SessionLog";
import type { SessionView } from "@/features/session/useSessionPages";
import { recordedFrame } from "@/lib/recorded-frame";
import { roleIcons } from "./AgentCard";
import { reviewDecision } from "./delegation";

/** Side panel for one Agent session; Reviewer targets also pick a review round. */
export function AgentConversation({
  snapshot,
  selected,
  roster,
  active,
  readonly,
  historical,
  navigating,
  onSelect,
  children,
}: {
  snapshot: Snapshot;
  selected: string;
  roster: AgentNode[];
  active: AgentNode[];
  readonly: boolean;
  historical: boolean;
  navigating: boolean;
  onSelect: (target: string | null) => void;
  children: ReactNode;
}) {
  const [promptHost, setPromptHost] = useState<HTMLDivElement | null>(null);
  const [view, setView] = useState<SessionView>("context");
  const selectedReview = snapshot.reviews.find(
    (r) => `review:${r.review_id}` === selected,
  );
  const savedWorker = snapshot.workers.find(
    (w) =>
      w.worker_id === selected ||
      `reviewer:${w.worker_id}` === selected ||
      w.worker_id === selectedReview?.worker_id,
  );
  const researcher = selected === "researcher";
  if (!researcher && !savedWorker) return null;
  const reviewer = selected.startsWith("reviewer:") || Boolean(selectedReview);
  const reviews = snapshot.reviews
    .filter((r) => r.worker_id === savedWorker?.worker_id)
    .reverse();
  const latestTarget = savedWorker && `reviewer:${savedWorker.worker_id}`;
  const reviewing = reviews.some(isReviewActive);
  // The latest round can be interrupted without submitted feedback.
  const review = selectedReview ?? (reviewer ? reviews[0] : undefined);
  const sessionTarget = review ? `review:${review.review_id}` : selected;
  const session = researcher
    ? snapshot.research.researcher_session
    : reviewer
      ? review?.session
      : savedWorker?.session;
  const chosen = roster.find((n) => n.target === selected);
  const label = researcher
    ? "Researcher"
    : reviewer
      ? review
        ? `Reviewer · ${review.reviewer_id}`
        : "Reviewer"
      : `Worker · ${savedWorker?.worker_id ?? selected}`;
  const status = review ? review.status : (chosen?.status ?? "unknown");
  const role = researcher ? "researcher" : reviewer ? "reviewer" : "worker";
  const RoleIcon = roleIcons[role];
  const error = researcher
    ? snapshot.research.last_error
    : reviewer
      ? null
      : savedWorker?.last_error;
  return (
    <section
      className="side-drawer agent-context-drawer conversation"
      aria-label={`${label} conversation`}
    >
      <header className="drawer-header">
        <span className={`agent-avatar large role-${role}`} aria-hidden>
          <RoleIcon />
        </span>
        <div className="drawer-title">
          <p className="eyebrow">
            <MessageSquareText aria-hidden />
            Agent conversation
          </p>
          <h3>{label}</h3>
          <div className="drawer-meta">
            <StatusBadge status={status} />
            {(!researcher ||
              readonly ||
              !canAcceptResearcherInput(snapshot.research)) && (
              <Badge>read only</Badge>
            )}
          </div>
        </div>
        <IconButton
          icon={X}
          label="Close Agent conversation"
          onClick={() => onSelect(null)}
        />
      </header>
      <div className="drawer-body">
        <div ref={setPromptHost} className="agent-system-prompt" />
        {error && <Notice tone="danger">{error.message}</Notice>}
        {reviewer && (
          <section className="review-round-panel" aria-label="Review details">
            <label className="review-session-picker">
              <span>Review round</span>
              <Select
                aria-label="Review round"
                value={selected}
                onChange={(e) => onSelect(e.target.value)}
              >
                <option value={latestTarget!}>
                  {reviewing ? "Current review" : "Latest review"}
                  {reviews.length > 0 && ` · Round ${reviews.length}`}
                </option>
                {reviews.map((r, index) => (
                  <option key={r.review_id} value={`review:${r.review_id}`}>
                    Round {reviews.length - index} ·{" "}
                    {new Date(r.created_at).toLocaleString()}
                  </option>
                ))}
              </Select>
            </label>
            {review && (
              <dl className="review-round-details kv">
                <div>
                  <dt>Worker</dt>
                  <dd>
                    <Button
                      variant="link"
                      size="sm"
                      className="review-worker-link"
                      trailingIcon={ArrowUpRight}
                      onClick={() => onSelect(review.worker_id)}
                    >
                      {review.worker_id}
                    </Button>
                  </dd>
                </div>
                <div>
                  <dt>Commit under review</dt>
                  <dd>
                    <code title={review.reviewed_commit}>
                      {review.reviewed_commit.slice(0, 12)}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>Decision</dt>
                  <dd>
                    <Badge
                      tone={
                        review.status !== "completed"
                          ? "neutral"
                          : review.decision === "approved"
                            ? "success"
                            : review.decision === "changes_requested"
                              ? "warning"
                              : "neutral"
                      }
                    >
                      {reviewDecision(review)}
                    </Badge>
                  </dd>
                </div>
              </dl>
            )}
            {review?.last_error && (
              <p className="review-error">
                <strong>Review {review.status}:</strong>{" "}
                {review.last_error.message}
              </p>
            )}
            {review?.feedback && (
              <details className="review disclosure" key={review.review_id}>
                <DisclosureSummary>Review feedback</DisclosureSummary>
                <MarkdownDocument content={review.feedback} />
              </details>
            )}
          </section>
        )}
        {!researcher && !reviewer && (reviews.length > 0 || reviewing) && (
          <Button
            className="drawer-link"
            size="sm"
            icon={History}
            trailingIcon={ArrowUpRight}
            onClick={() => onSelect(latestTarget!)}
          >
            View Reviewer history
          </Button>
        )}
        <SessionLog
          key={`${sessionTarget}:${session?.session_id ?? "pending"}`}
          target={sessionTarget}
          session={session}
          frame={recordedFrame(snapshot)}
          historical={historical}
          navigating={navigating}
          live={
            !historical &&
            !isResearchStopped(snapshot.research) &&
            (review
              ? isReviewActive(review)
              : active.some((agent) => agent.target === selected))
          }
          promptHost={promptHost}
          view={view}
          onViewChange={setView}
          pendingMessages={
            researcher
              ? snapshot.messages.filter((message) => !message.acknowledged_at)
              : []
          }
        />
      </div>
      {researcher && <div className="drawer-footer">{children}</div>}
    </section>
  );
}

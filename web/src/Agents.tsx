import { useEffect, useState, type ReactNode } from "react";
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type NodeProps,
  type Node,
  useNodesInitialized,
  useReactFlow,
} from "@xyflow/react";
import type { Review, Snapshot } from "../../src/protocol";
import { activeAgents, type AgentNode } from "../../src/ui/agents";
import { isResearchStopped } from "../../src/domain/research";
import { workerDescription } from "../../src/domain/worker";
import { SessionLog } from "./SessionLog";
import { MarkdownDocument } from "./MarkdownDocument";

type GraphNode = Node<AgentNode & Record<string, unknown>, "agent">;
function AgentCard({ data }: NodeProps<GraphNode>) {
  return (
    <article className={`agent-node agent-${data.role}`}>
      {data.role !== "researcher" && (
        <Handle type="target" position={Position.Left} />
      )}
      <strong>{data.label}</strong>
      <span className="agent-node-status">
        <span className={`status-dot ${data.status}`} />
        {data.status}
      </span>
      <p>{data.description}</p>
      {data.role !== "reviewer" && (
        <Handle type="source" position={Position.Right} />
      )}
    </article>
  );
}
const nodeTypes = { agent: AgentCard };

function reviewDecision(review: Review): string {
  if (review.status === "running") return "Awaiting decision";
  if (review.status !== "completed") return "No completed decision";
  if (review.decision === "approved") return "Approved";
  if (review.decision === "changes_requested") return "Changes requested";
  return "No decision recorded";
}

function FitDelegation({ topology }: { topology: string }) {
  const initialized = useNodesInitialized();
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!initialized) return;
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.16, maxZoom: 1 });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, topology, fitView]);
  return null;
}

export function Agents({
  snapshot,
  selected,
  onSelect,
  readonly,
  children,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (target: string | null) => void;
  readonly: boolean;
  children: ReactNode;
}) {
  const [includeSaved, setIncludeSaved] = useState(false);
  const [promptHost, setPromptHost] = useState<HTMLDivElement | null>(null);
  // Controlled nodes must carry React Flow's measurements across snapshot updates.
  const [measurements, setMeasurements] = useState<
    Record<string, { width: number; height: number }>
  >({});
  useEffect(() => {
    if (!selected) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onSelect(null);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [selected, onSelect]);
  const active = activeAgents(snapshot, isResearchStopped(snapshot.research));
  const selectedReview = snapshot.reviews.find(
    (r) => `review:${r.review_id}` === selected,
  );
  const savedWorker = snapshot.workers.find(
    (w) =>
      w.worker_id === selected ||
      `reviewer:${w.worker_id}` === selected ||
      w.worker_id === selectedReview?.worker_id,
  );
  const workers = snapshot.workers.filter(
    (w) =>
      includeSaved ||
      w === savedWorker ||
      active.some((a) => a.target === w.worker_id),
  );
  const root = {
    ...active[0]!,
    description: "Research decisions and proposals",
  };
  const roster: AgentNode[] = [root];
  const nodes: GraphNode[] = [
    {
      id: root.target,
      type: "agent",
      position: { x: 0, y: Math.max(0, workers.length - 1) * 85 },
      data: root,
      selected: selected === root.target,
    },
  ];
  const edges: { id: string; source: string; target: string }[] = [];
  for (const [index, worker] of workers.entries()) {
    const data: AgentNode = active.find(
      (a) => a.target === worker.worker_id,
    ) ?? {
      target: worker.worker_id,
      role: "worker",
      workerId: worker.worker_id,
      label: `Worker · ${worker.worker_id}`,
      status: worker.status,
      description: workerDescription(worker),
      prefix: "",
    };
    roster.push(data);
    nodes.push({
      id: data.target,
      type: "agent",
      position: { x: 330, y: index * 170 },
      data: { ...data },
      selected: selected === data.target,
    });
    edges.push({
      id: `worker:${data.target}`,
      source: "researcher",
      target: data.target,
    });
    const activeReview = active.find(
      (a) => a.target === `reviewer:${worker.worker_id}`,
    );
    if (
      activeReview ||
      ((includeSaved || worker === savedWorker) &&
        (snapshot.reviews.some((r) => r.worker_id === worker.worker_id) ||
          selected === `reviewer:${worker.worker_id}`))
    ) {
      const review: AgentNode = activeReview ?? {
        target: `reviewer:${worker.worker_id}`,
        role: "reviewer",
        workerId: worker.worker_id,
        label: "Reviewer",
        status:
          snapshot.reviews
            .filter((r) => r.worker_id === worker.worker_id)
            .at(-1)?.status ?? "unknown",
        description: "Saved review rounds",
        prefix: "",
      };
      roster.push(review);
      nodes.push({
        id: review.target,
        type: "agent",
        position: { x: 660, y: index * 170 },
        data: {
          ...review,
          description: `${snapshot.reviews.filter((r) => r.worker_id === worker.worker_id).length} review rounds · open to choose`,
        },
        selected:
          selected === review.target ||
          selectedReview?.worker_id === worker.worker_id,
      });
      edges.push({
        id: review.target,
        source: data.target,
        target: review.target,
      });
    }
  }
  const researcher = selected === "researcher";
  const reviewer = selected?.startsWith("reviewer:") || Boolean(selectedReview);
  const reviews = snapshot.reviews
    .filter((r) => r.worker_id === savedWorker?.worker_id)
    .slice()
    .sort((a, b) => b.created_at - a.created_at);
  const latestTarget = savedWorker && `reviewer:${savedWorker.worker_id}`;
  const reviewing = savedWorker?.status === "reviewing";
  // The latest watermark may include an interrupted review with no submitted feedback.
  const sessionTarget = selected;
  const review = selectedReview ?? (reviewer ? reviews[0] : undefined);
  const chosen = roster.find((n) => n.target === selected);
  const label = researcher
    ? "Researcher"
    : reviewer
      ? review
        ? `Reviewer · ${review.reviewer_id}`
        : "Reviewer"
      : `Worker · ${savedWorker?.worker_id ?? selected}`;
  return (
    <section>
      <div className="section-heading">
        <div>
          <p className="eyebrow">DELEGATION</p>
          <h2>Agents</h2>
        </div>
        <label className="history-agents-toggle">
          <input
            type="checkbox"
            checked={includeSaved}
            onChange={(e) => setIncludeSaved(e.target.checked)}
          />
          Show saved Agents
        </label>
      </div>
      <p className="muted">
        Researcher → Worker → Reviewer. Select a node to view its conversation.
        Worker ancestry is shown in Population.
      </p>
      <p className="muted">
        {includeSaved
          ? "Showing current and saved Agents from this research."
          : "Showing unfinished Workers and active Reviewers from this research. Show saved Agents also includes completed, abandoned, cancelled, failed and interrupted Workers and saved reviews."}
        {savedWorker &&
          !active.some((node) => node.workerId === savedWorker.worker_id) &&
          " The opened historical branch is also included."}
      </p>
      <div
        className="tree-canvas agents-canvas"
        aria-label="Agent delegation canvas"
      >
        <ReactFlow
          nodes={nodes.map((node) => ({
            ...node,
            measured: measurements[node.id],
          }))}
          onNodesChange={(changes) =>
            setMeasurements((current) => {
              let next = current;
              for (const change of changes) {
                if (change.type !== "dimensions" || !change.dimensions)
                  continue;
                const previous = current[change.id];
                if (
                  previous?.width === change.dimensions.width &&
                  previous?.height === change.dimensions.height
                )
                  continue;
                if (next === current) next = { ...current };
                next[change.id] = change.dimensions;
              }
              return next;
            })
          }
          edges={edges}
          nodeTypes={nodeTypes}
          fitView
          minZoom={0.2}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={false}
          onNodeClick={(_, node) => onSelect(node.id)}
          onKeyDown={(event) => {
            const target =
              event.target instanceof Element
                ? event.target.closest<HTMLElement>(".react-flow__node")
                : null;
            if (target && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              onSelect(target.dataset.id!);
            }
          }}
        >
          <FitDelegation topology={nodes.map((node) => node.id).join(",")} />
          <Background color="#293c35" gap={22} />
          <Controls showInteractive={false} />
          <MiniMap nodeColor="#426b5c" maskColor="#101719aa" />
        </ReactFlow>
      </div>
      {selected && sessionTarget && (researcher || savedWorker) && (
        <section
          className="agent-context-drawer conversation"
          aria-label={`${label} conversation`}
        >
          <header className="section-heading">
            <div>
              <p className="eyebrow">AGENT CONVERSATION</p>
              <h3>{label}</h3>
              <p className="muted">
                {review ? review.status : (chosen?.status ?? "Saved session")}
                {(!researcher || readonly) && " · read only"}
              </p>
            </div>
            <button
              aria-label="Close Agent conversation"
              onClick={() => onSelect(null)}
            >
              ×
            </button>
          </header>
          <div ref={setPromptHost} className="agent-system-prompt" />
          {reviewer && (
            <section className="review-round-panel" aria-label="Review details">
              <label className="review-session-picker">
                Review round
                <select
                  aria-label="Review round"
                  value={sessionTarget}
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
                </select>
              </label>
              {review && (
                <dl className="review-round-details">
                  <div>
                    <dt>Worker</dt>
                    <dd>
                      <button
                        className="review-worker-link"
                        onClick={() => onSelect(review.worker_id)}
                      >
                        {review.worker_id} ↗
                      </button>
                    </dd>
                  </div>
                  <div>
                    <dt>Commit under review</dt>
                    <dd>
                      <code title={review.candidate_commit}>
                        {review.candidate_commit.slice(0, 12)}
                      </code>
                    </dd>
                  </div>
                  <div>
                    <dt>Decision</dt>
                    <dd
                      className={
                        review.status === "completed" &&
                        review.decision === "approved"
                          ? "review-approved"
                          : review.status === "completed" &&
                              review.decision === "changes_requested"
                            ? "review-changes-requested"
                            : undefined
                      }
                    >
                      {reviewDecision(review)}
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
                <details className="review" key={review.review_id}>
                  <summary>Review feedback</summary>
                  <MarkdownDocument content={review.feedback} />
                </details>
              )}
            </section>
          )}
          {!researcher && !reviewer && (reviews.length > 0 || reviewing) && (
            <button onClick={() => onSelect(latestTarget!)}>
              View Reviewer history ↗
            </button>
          )}
          <SessionLog
            key={sessionTarget}
            target={sessionTarget}
            seq={snapshot.as_of_seq}
            status={review ? review.status : (chosen?.status ?? "saved")}
            live={
              !readonly &&
              (review
                ? review.status === "running"
                : active.some((agent) => agent.target === sessionTarget))
            }
            promptHost={promptHost}
            initialView="context"
            pendingMessages={
              researcher
                ? snapshot.messages.filter(
                    (message) => !message.acknowledged_at,
                  )
                : []
            }
          />
          {researcher && children}
        </section>
      )}
    </section>
  );
}

import { isReviewActive } from "@evo/domain/review";
import type { Edge, Node } from "@xyflow/react";
import type { Review, Snapshot, Worker } from "@evo/protocol";
import { activeAgents, type AgentNode } from "@evo/ui/agents";
import { isResearchStopped } from "@evo/domain/research";
import { workerDescription } from "@evo/domain/worker";

export type AgentGraphNode = Node<AgentNode & Record<string, unknown>, "agent">;

const column = 360;
const row = 150;

/**
 * Researcher → Worker → Reviewer delegation graph. Saved Workers join the graph
 * when requested, or when the current selection belongs to one of them.
 */
export function delegationGraph(
  snapshot: Snapshot,
  selected: string | null,
  includeSaved: boolean,
) {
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
  const root: AgentNode = {
    ...active[0]!,
    description: "Research decisions and proposals",
  };
  const roster: AgentNode[] = [root];
  const nodes: AgentGraphNode[] = [
    {
      id: root.target,
      type: "agent",
      position: { x: 0, y: (Math.max(0, workers.length - 1) * row) / 2 },
      data: { ...root },
      selected: selected === root.target,
    },
  ];
  const edges: Edge[] = [];
  for (const [index, worker] of workers.entries()) {
    const data = workerNode(worker, active);
    roster.push(data);
    nodes.push({
      id: data.target,
      type: "agent",
      position: { x: column, y: index * row },
      data: { ...data },
      selected: selected === data.target,
    });
    edges.push({
      id: `worker:${data.target}`,
      source: "researcher",
      target: data.target,
      animated: active.some((a) => a.target === data.target),
    });
    const activeReview = active.find(
      (a) => a.target === `reviewer:${worker.worker_id}`,
    );
    const rounds = snapshot.reviews.filter(
      (r) => r.worker_id === worker.worker_id,
    );
    if (
      activeReview ||
      ((includeSaved || worker === savedWorker) &&
        (rounds.length > 0 || selected === `reviewer:${worker.worker_id}`))
    ) {
      const review: AgentNode = activeReview ?? {
        target: `reviewer:${worker.worker_id}`,
        role: "reviewer",
        workerId: worker.worker_id,
        label: "Reviewer",
        status: rounds.at(-1)?.status ?? "unknown",
        description: "Saved review rounds",
        prefix: "",
      };
      roster.push(review);
      nodes.push({
        id: review.target,
        type: "agent",
        position: { x: column * 2, y: index * row },
        data: {
          ...review,
          description: `${rounds.length} review rounds · open to choose`,
        },
        selected:
          selected === review.target ||
          selectedReview?.worker_id === worker.worker_id,
      });
      edges.push({
        id: review.target,
        source: data.target,
        target: review.target,
        animated: Boolean(activeReview),
      });
    }
  }
  return { active, roster, nodes, edges, savedWorker, selectedReview };
}

function workerNode(worker: Worker, active: AgentNode[]): AgentNode {
  return (
    active.find((a) => a.target === worker.worker_id) ?? {
      target: worker.worker_id,
      role: "worker",
      workerId: worker.worker_id,
      label: `Worker · ${worker.worker_id}`,
      status: worker.status,
      description: workerDescription(worker),
      prefix: "",
    }
  );
}

export function reviewDecision(review: Review): string {
  if (review.status === "api_error") return "API error · awaiting recovery";
  if (isReviewActive(review)) return "Awaiting decision";
  if (review.status !== "completed") return "No completed decision";
  if (review.decision === "approved") return "Approved";
  if (review.decision === "changes_requested") return "Changes requested";
  return "No decision recorded";
}

import { isReviewActive } from "@evo/domain/review";
import type { Edge, Node } from "@xyflow/react";
import type { Review, Snapshot, Worker } from "@evo/protocol";
import { activeAgents, type AgentNode } from "@evo/ui/agents";
import { isResearchStopped } from "@evo/domain/research";
import { workerDescription } from "@evo/domain/worker";

export type AgentGraphNode = Node<AgentNode & Record<string, unknown>, "agent">;

const column = 360;
const row = 150;
const initialRows = 3;
export const savedWorkerLimit = 100;

export function fitRecentAgents(node: Node) {
  return node.position.y < initialRows * row;
}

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
  const activeByTarget = new Map(active.map((agent) => [agent.target, agent]));
  const workers = snapshot.workers.filter((worker) =>
    activeByTarget.has(worker.worker_id),
  );
  let hidden = 0;
  if (includeSaved) {
    const saved = snapshot.workers
      .filter((worker) => !activeByTarget.has(worker.worker_id))
      .sort(
        (a, b) =>
          (b.finished_at ?? b.created_at) - (a.finished_at ?? a.created_at) ||
          b.created_at - a.created_at ||
          b.worker_id.localeCompare(a.worker_id),
      );
    workers.push(...saved.slice(0, savedWorkerLimit));
    hidden = saved.length - Math.min(saved.length, savedWorkerLimit);
  }
  const openedOlder = Boolean(savedWorker && !workers.includes(savedWorker));
  if (savedWorker && openedOlder) {
    workers.push(savedWorker);
    if (includeSaved) hidden--;
  }
  const visibleIds = new Set(workers.map(({ worker_id }) => worker_id));
  const reviewsByWorker = new Map<string, Review[]>();
  for (const review of snapshot.reviews) {
    if (!visibleIds.has(review.worker_id)) continue;
    const rounds = reviewsByWorker.get(review.worker_id);
    if (rounds) rounds.push(review);
    else reviewsByWorker.set(review.worker_id, [review]);
  }
  const root: AgentNode = {
    ...active[0]!,
    description: "Plans the research and proposes changes",
  };
  const roster: AgentNode[] = [root];
  // Keep short rosters visible in full. Long lists open at a readable scale.
  const focusRecent = includeSaved && workers.length > 2 * initialRows;
  const rowsToFit = focusRecent ? initialRows : workers.length;
  const nodes: AgentGraphNode[] = [
    {
      id: root.target,
      type: "agent",
      position: { x: 0, y: (Math.max(0, rowsToFit - 1) * row) / 2 },
      data: { ...root },
      selected: selected === root.target,
    },
  ];
  const edges: Edge[] = [];
  for (const [index, worker] of workers.entries()) {
    const activeWorker = activeByTarget.get(worker.worker_id);
    const data = activeWorker ?? workerNode(worker);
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
      animated: Boolean(activeWorker),
    });
    const activeReview = activeByTarget.get(`reviewer:${worker.worker_id}`);
    const rounds = reviewsByWorker.get(worker.worker_id) ?? [];
    if (
      activeReview ||
      ((includeSaved || worker === savedWorker) &&
        (rounds.length > 0 || selected === `reviewer:${worker.worker_id}`))
    ) {
      const review: AgentNode = {
        ...(activeReview ?? {
          target: `reviewer:${worker.worker_id}`,
          role: "reviewer",
          workerId: worker.worker_id,
          label: "Reviewer",
          status: rounds.at(-1)?.status ?? "unknown",
          prefix: "",
        }),
        description: rounds.length
          ? `${rounds.length} review ${rounds.length === 1 ? "round" : "rounds"}`
          : "Review starting",
      };
      roster.push(review);
      nodes.push({
        id: review.target,
        type: "agent",
        position: { x: column * 2, y: index * row },
        data: { ...review },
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
  return { active, roster, nodes, edges, openedOlder, hidden, focusRecent };
}

function workerNode(worker: Worker): AgentNode {
  return {
    target: worker.worker_id,
    role: "worker",
    workerId: worker.worker_id,
    label: `Worker · ${worker.worker_id}`,
    status: worker.status,
    description: workerDescription(worker),
    prefix: "",
  };
}

export function reviewDecision(review: Review): string {
  if (review.status === "api_error") return "API error · awaiting recovery";
  if (isReviewActive(review)) return "Awaiting decision";
  if (review.status !== "completed") return "No completed decision";
  if (review.decision === "approved") return "Approved";
  if (review.decision === "changes_requested") return "Changes requested";
  return "No decision recorded";
}

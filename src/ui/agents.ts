import type { Snapshot } from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import { isReviewActive } from "../domain/review.js";
import { workerDescription } from "../domain/worker.js";

export interface AgentNode {
  target: string;
  role: "researcher" | "worker" | "reviewer";
  workerId?: string;
  label: string;
  prefix: string;
  status: string;
  description: string;
}

/** This tree represents current delegation, not code inheritance. */
export function activeAgents(
  snapshot: Pick<Snapshot, "workers" | "reviews" | "evaluation_queue"> & {
    research: Pick<Snapshot["research"], "researcher_status">;
  },
  readOnly = false,
): AgentNode[] {
  const nodes: AgentNode[] = [
    {
      target: "researcher",
      role: "researcher",
      label: "Researcher",
      prefix: "",
      status: readOnly ? "stopped" : snapshot.research.researcher_status,
      description: "Enter to read the Researcher’s conversation",
    },
  ];
  const workers = readOnly
    ? []
    : snapshot.workers
        .filter((worker) => !TERMINAL_WORKERS.has(worker.status))
        .slice()
        .sort(
          (a, b) =>
            a.created_at - b.created_at ||
            a.worker_id.localeCompare(b.worker_id),
        );
  const activeReviews = new Map(
    snapshot.reviews
      .filter(isReviewActive)
      .map((review) => [review.worker_id, review]),
  );
  for (const [index, worker] of workers.entries()) {
    const last = index === workers.length - 1;
    nodes.push({
      target: worker.worker_id,
      role: "worker",
      workerId: worker.worker_id,
      label: workerLabel(worker.worker_id),
      prefix: last ? "└─ " : "├─ ",
      status: workerStatus(snapshot, worker),
      description: workerDescription(worker),
    });
    const currentReview = activeReviews.get(worker.worker_id);
    if (currentReview || worker.status === "reviewing")
      nodes.push({
        target: "reviewer:" + worker.worker_id,
        role: "reviewer",
        workerId: worker.worker_id,
        label: "Reviewer",
        prefix: (last ? "   " : "│  ") + "└─ ",
        status: currentReview?.status ?? "starting",
        description: "Enter to read the Reviewer’s conversation (read only)",
      });
  }
  return nodes;
}

/** A queued candidate is still `evaluating`, but is not running yet. */
export function workerStatus(
  snapshot: Pick<Snapshot, "evaluation_queue">,
  worker: Pick<Snapshot["workers"][number], "worker_id" | "status">,
): string {
  return worker.status !== "api_error" &&
    snapshot.evaluation_queue?.includes(worker.worker_id)
    ? "waiting for experiment"
    : worker.status;
}

/** Stable identity shared by the delegation tree and population list. */
export function workerLabel(id: string): string {
  return "Worker " + id;
}

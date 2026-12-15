import type { Role } from "../protocol/index.js";
import type { Store } from "../store/index.js";

// The runner checks before and after waiting. The Supervisor also checks on
// arrival, since a pause can overtake an admission request on the IPC channel.
export function modelRequestState(
  store: Store,
  {
    researchId,
    role,
    workerId,
    reviewRequestId,
  }: {
    researchId: string;
    role: Role;
    workerId?: string;
    reviewRequestId?: string;
  },
): "ready" | "paused" | "closed" {
  const research = store.getResearch(researchId);
  if (research.status === "stopped") return "closed";
  const status =
    role === "researcher"
      ? research.researcher_status
      : role === "worker"
        ? store.worker(researchId, workerId!).status
        : store
            .reviews(researchId, workerId!)
            .find((r) => r.review_id === reviewRequestId)?.status;
  if (
    !status ||
    [
      "failed",
      "interrupted",
      "cancelled",
      "cancelling",
      "stopped",
      "completed",
      "abandoned",
    ].includes(status)
  )
    return "closed";
  return research.status === "running" && status !== "api_error"
    ? "ready"
    : "paused";
}

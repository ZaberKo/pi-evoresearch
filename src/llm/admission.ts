import { setTimeout as delay } from "node:timers/promises";
import type { Role } from "../protocol/index.js";
import type { Store } from "../store/index.js";

interface ModelRequestOwner {
  researchId: string;
  role: Role;
  workerId?: string;
  reviewRequestId?: string;
}

// The runner checks before and after waiting. The Supervisor also checks on
// arrival, since a pause can overtake an admission request on the IPC channel.
export function modelRequestState(
  store: Store,
  { researchId, role, workerId, reviewRequestId }: ModelRequestOwner,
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

// A paused runner may wait for resume. The Supervisor must always reply
// immediately on pause so the runner can withdraw its pending request.
export function runnerAdmission(
  store: Store,
  owner: ModelRequestOwner,
  stop: AbortSignal,
) {
  const state = () => modelRequestState(store, owner);
  return {
    canRequest: () => state() === "ready",
    async waitBeforeRequest(caller?: AbortSignal) {
      const signal = caller ? AbortSignal.any([caller, stop]) : stop;
      while (true) {
        signal.throwIfAborted();
        const current = state();
        if (current === "closed")
          throw new Error("Agent is no longer available for model requests.");
        if (current === "ready") return;
        await delay(40, undefined, { signal });
      }
    },
  };
}

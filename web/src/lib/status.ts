import type { Snapshot, Worker } from "@evo/protocol";

export type Tone =
  "accent" | "info" | "success" | "warning" | "danger" | "neutral";

const tones: Record<string, Tone> = {
  running: "info",
  evaluating: "info",
  starting: "info",
  compacting: "info",
  queued: "neutral",
  "waiting for experiment": "warning",
  waiting: "warning",
  reviewing: "warning",
  cancelling: "warning",
  interrupted: "warning",
  paused: "warning",
  completed: "success",
  succeeded: "success",
  approved: "success",
  idle: "accent",
  api_error: "danger",
  failed: "danger",
  abandoned: "neutral",
  cancelled: "neutral",
  stopped: "neutral",
  unknown: "neutral",
};

export function statusTone(status: string): Tone {
  return tones[status] ?? "neutral";
}

/** Whether the status represents work in progress, used for a pulsing indicator. */
export function isLiveStatus(status: string): boolean {
  return statusTone(status) === "info";
}

export function isWaitingForExperiment(snapshot: Snapshot, workerId: string) {
  return snapshot.evaluation_queue?.includes(workerId) ?? false;
}

/** Worker status with the live evaluation queue folded in. */
export function workerState(
  snapshot: Snapshot,
  worker: Worker,
): { status: string; label: string } {
  if (worker.status === "api_error")
    return { status: worker.status, label: "API error" };
  return isWaitingForExperiment(snapshot, worker.worker_id)
    ? { status: "waiting", label: "Waiting for experiment" }
    : { status: worker.status, label: worker.status };
}

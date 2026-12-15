import type { Worker } from "../protocol/index.js";
/** Explicit proposal description; never inferred from Markdown. */
export function workerDescription(
  worker: Pick<Worker, "description" | "worker_id"> | null | undefined,
): string {
  return worker?.description || worker?.worker_id || "Baseline";
}

/** A repository-relative Git object name stays usable after checkout cleanup. */
export function deliveryFile(
  worker: Pick<Worker, "final_commit" | "branch">,
  name: "assignment.md" | "report.md" | "result.json",
): string | null {
  return worker.final_commit
    ? `${worker.final_commit}:${worker.branch}/${name}`
    : null;
}

import type { Worker } from "../protocol/index.js";
/** Explicit proposal description; never inferred from Markdown. */
export function workerDescription(
  worker: Pick<Worker, "description" | "worker_id"> | null | undefined,
): string {
  return worker?.description || worker?.worker_id || "Baseline";
}

import type { Worker } from "../../src/protocol/index.js";
import type { ResearchService } from "../../src/supervisor/service.js";

/** Arrange persisted Worker fixtures without exposing arbitrary runtime edits. */
export function patchWorker(
  service: ResearchService,
  workerId: string,
  patch: Partial<Worker>,
): Worker {
  return service.store.mutate(
    service.researchId,
    "worker_fixture",
    (mutation) => {
      const worker = service.store.worker(service.researchId, workerId);
      const updated = { ...worker, ...patch };
      service.store.saveWorker(mutation, updated);
      service.lifecycle.settle(mutation);
      return updated;
    },
  ).result;
}

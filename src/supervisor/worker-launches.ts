import type { Worker } from "../protocol/index.js";
import type { Store, Mutation } from "../store/index.js";
import { eq } from "drizzle-orm";
import { rpcCalls } from "../store/schema.js";
import { fail } from "../util.js";

export const undeliveredLaunchReason =
  "Worker launch failed: its successful tool return was not saved before the Researcher exited or the tool failed.";

/** Cancellation can finish before the caller's outcome is known. */
export function mayHaveUndeliveredLaunch(worker: Worker): boolean {
  return (
    worker.researcher_session_snapshot !== null &&
    ["queued", "cancelling", "cancelled"].includes(worker.status)
  );
}

/** Called in the owner's transaction, after its unstarted resources are closed. */
export function rollbackWorkerLaunch(
  store: Store,
  m: Mutation,
  worker: Worker,
) {
  if (!mayHaveUndeliveredLaunch(worker))
    fail("Only an unstarted launch can be withdrawn");
  if (m.research.worker_launches < 1)
    fail("Worker launch accounting is inconsistent");
  const requestId = store.proposalRequest(
    m.research.research_id,
    worker.worker_id,
  );
  worker.status = "failed";
  worker.last_error = {
    source: "supervisor",
    operation: "launch_worker",
    message: undeliveredLaunchReason,
    occurred_at: new Date().toISOString(),
  };
  store.saveWorker(m, worker);
  m.research.worker_launches--;
  // Retain the acceptance receipt as history, but never redeliver its success.
  store.orm
    .update(rpcCalls)
    .set({
      result: "null",
      error_message: undeliveredLaunchReason,
      error_code: "launch_failed",
      finished_at: Date.now(),
    })
    .where(eq(rpcCalls.id, requestId))
    .run();
  return { worker_id: worker.worker_id, status: worker.status };
}

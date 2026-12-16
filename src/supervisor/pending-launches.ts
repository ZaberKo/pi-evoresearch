import {
  completeLaunchSnapshot,
  recordedLaunchResult,
} from "../pi/launch-context.js";
import {
  NONTERMINAL_WORKER_STATUSES,
  type SessionRef,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { mayHaveUndeliveredLaunch } from "./worker-launches.js";

interface PendingReturn {
  source: SessionRef;
  requestId?: string;
  outcome?: "pending" | "failed";
}

/**
 * A saved tool return releases its own Worker. Its Reviewer's context must
 * wait for the rest of the tool batch, even after that Worker starts.
 */
export class PendingLaunches {
  private readonly returns = new Map<string, PendingReturn>();
  private readonly snapshots = new Map<string, SessionRef>();
  private readonly directory: string;

  constructor(
    private readonly store: Store,
    private readonly researchId: string,
  ) {
    this.directory = store.getResearch(researchId).directory;
    // Seed once. A cancellation can finish before its launch returns.
    for (const id of store.workerIds(researchId, [
      ...NONTERMINAL_WORKER_STATUSES,
      "cancelled",
    ])) {
      const worker = store.worker(researchId, id);
      const source = worker.researcher_session_snapshot;
      if (!source) continue;
      if (mayHaveUndeliveredLaunch(worker)) this.returns.set(id, { source });
      this.snapshots.set(id, source);
    }
  }

  accepted(id: string, source: SessionRef, requestId: string) {
    this.returns.set(id, { source, requestId });
    this.snapshots.set(id, source);
  }

  withdrawn(id: string) {
    this.returns.delete(id);
    this.snapshots.delete(id);
  }

  awaitingReturn(id: string) {
    return this.returns.has(id);
  }

  published(session: SessionRef) {
    for (const [id, entry] of this.returns)
      if (entry.source.file_path === session.file_path)
        this.checkReturn(id, entry);
    for (const [id, source] of this.snapshots)
      if (source.file_path === session.file_path)
        this.finalizeSnapshot(id, false);
  }

  private checkReturn(id: string, entry: PendingReturn) {
    if (entry.outcome === "failed") return;
    entry.requestId ??= this.store.proposalRequest(this.researchId, id);
    const result = recordedLaunchResult(
      entry.source,
      this.directory,
      entry.requestId,
    );
    if (result === "succeeded") this.returns.delete(id);
    else entry.outcome = result;
  }

  /** While the writer is live, publications wake pending calls. At exit the
   * file may contain a final return that the writer never published. */
  withdrawals(sourceEnded: boolean) {
    const ids: string[] = [];
    for (const [id, entry] of this.returns) {
      if (!entry.outcome || sourceEnded) this.checkReturn(id, entry);
      if (this.returns.has(id) && (sourceEnded || entry.outcome === "failed"))
        ids.push(id);
    }
    return ids;
  }

  finalizeSnapshot(workerId: string, sourceEnded: boolean): boolean {
    const initial = this.snapshots.get(workerId);
    if (!initial) return true;
    const complete = completeLaunchSnapshot(
      initial,
      this.directory,
      sourceEnded,
    );
    if (!complete) return false;
    if (complete.leaf_id !== initial.leaf_id)
      this.store.mutate(
        this.researchId,
        "researcher_session_snapshot_completed",
        (m) => {
          const current = this.store.worker(this.researchId, workerId);
          if (
            current.researcher_session_snapshot?.branch_hash !==
            initial.branch_hash
          )
            return;
          this.store.saveWorker(m, {
            ...current,
            researcher_session_snapshot: complete,
          });
        },
      );
    this.snapshots.delete(workerId);
    return true;
  }
}

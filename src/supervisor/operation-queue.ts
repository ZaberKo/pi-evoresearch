import { executionErrorText } from "../error-text.js";
import type { Store } from "../store/index.js";
import { findDatabaseError } from "../store/errors.js";
import { errorCode } from "../util.js";

export const PENDING_OPERATION = Symbol("pending operation");

/** Durable mailbox delivery. Evaluation admission keeps insertion order while
 * independent role operations can settle concurrently. Ownership stays in Supervisor.
 */
export class OperationQueue {
  private inflight = new Set<string>();
  private admittingEvaluation = false;
  constructor(
    private store: Store,
    private researchId: string,
    private owner: {
      dispatch(
        requestId: string,
        method: string,
        args: unknown,
      ): Promise<unknown>;
      retired(): boolean;
      failed(error: unknown): void;
    },
  ) {}

  get size(): number {
    return this.inflight.size;
  }

  pump(): void {
    for (const item of this.store.pending(this.researchId, "supervisor")) {
      if (this.inflight.has(item.id)) continue;
      const admission = item.method === "begin_evaluation";
      if (admission && this.admittingEvaluation) continue;
      if (admission) this.admittingEvaluation = true;
      this.inflight.add(item.id);
      void Promise.resolve()
        .then(() =>
          this.owner.dispatch(item.id, item.method, JSON.parse(item.args)),
        )
        .then(
          (result) => {
            if (!this.owner.retired() && result !== PENDING_OPERATION)
              this.store.finish(item.id, result);
          },
          (error) => {
            if (!this.owner.retired()) {
              const databaseError = findDatabaseError(error);
              if (databaseError) this.owner.failed(databaseError);
              this.store.finish(
                item.id,
                null,
                executionErrorText(error),
                errorCode(error),
              );
            }
          },
        )
        .finally(() => {
          this.inflight.delete(item.id);
          if (admission) this.admittingEvaluation = false;
        })
        .catch((error) => {
          if (this.owner.retired()) return;
          try {
            this.owner.failed(error);
          } catch {}
        });
    }
  }
}

import { isDeepStrictEqual } from "node:util";
import { executionErrorText } from "../error-text.js";
import { findDatabaseError } from "../store/errors.js";
import { errorCode, fail } from "../util.js";

export const PENDING_OPERATION = Symbol("pending operation");
interface Operation {
  id: string;
  method: string;
  args: unknown;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** Only outstanding calls live here. Durable outcomes belong to the business transactions. */
export class OperationQueue {
  private readonly pending = new Map<string, Operation>();
  private readonly inflight = new Set<Operation>();
  private admittingEvaluation = false;
  constructor(
    private readonly owner: {
      dispatch(
        requestId: string,
        method: string,
        args: unknown,
      ): Promise<unknown>;
      retired(): boolean;
      failed(error: unknown): void;
    },
  ) {}

  get size() {
    return this.inflight.size;
  }
  get pendingCount() {
    return this.pending.size;
  }
  get(id: string) {
    return this.pending.get(id);
  }
  hasRole(nonce: string) {
    for (const item of this.pending.values()) {
      if ((item.args as { actor?: { nonce?: string } })?.actor?.nonce === nonce)
        return true;
    }
    return false;
  }
  waitingWorkers() {
    const workers: string[] = [];
    for (const item of this.pending.values()) {
      if (item.method !== "begin_evaluation") continue;
      const worker = (item.args as { worker_id?: string })?.worker_id;
      if (typeof worker === "string") workers.push(worker);
    }
    return workers;
  }

  async submit(id: string, method: string, args: unknown) {
    if (this.owner.retired()) fail("Supervisor stopped", "request_cancelled");
    const existing = this.pending.get(id);
    if (existing) {
      if (existing.method !== method || !isDeepStrictEqual(existing.args, args))
        fail("Request ID already in use with different arguments", "conflict");
      return existing.promise;
    }
    let resolve!: Operation["resolve"];
    let reject!: Operation["reject"];
    const promise = new Promise((ok, refuse) => {
      resolve = ok;
      reject = refuse;
    });
    this.pending.set(id, { id, method, args, resolve, reject, promise });
    queueMicrotask(() => this.pump());
    return promise;
  }
  finish(id: string, result: unknown, error?: string, code = "internal_error") {
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    if (error !== undefined)
      item.reject(Object.assign(new Error(error), { code }));
    else item.resolve(result);
  }
  close() {
    for (const id of this.pending.keys())
      this.finish(id, null, "Supervisor stopped", "request_cancelled");
  }

  pump(): void {
    if (this.owner.retired()) return;
    for (const item of this.pending.values()) {
      if (this.inflight.has(item)) continue;
      const admission = item.method === "begin_evaluation";
      if (admission && this.admittingEvaluation) continue;
      if (admission) this.admittingEvaluation = true;
      this.inflight.add(item);
      void this.run(item).finally(() => {
        this.inflight.delete(item);
        if (admission) this.admittingEvaluation = false;
      });
    }
  }
  private async run(item: Operation) {
    const current = () =>
      !this.owner.retired() && this.pending.get(item.id) === item;
    try {
      const result = await this.owner.dispatch(item.id, item.method, item.args);
      if (current() && result !== PENDING_OPERATION)
        this.finish(item.id, result);
    } catch (error) {
      if (this.owner.retired()) return;
      if (current())
        this.finish(item.id, null, executionErrorText(error), errorCode(error));
      const databaseError = findDatabaseError(error);
      if (databaseError) this.owner.failed(databaseError);
    }
  }
}

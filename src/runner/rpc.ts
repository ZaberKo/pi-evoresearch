import { Store } from "../store/index.js";
import { errorCode, fail, id, scheduleTimeout, sleep } from "../util.js";

/** Acknowledging a local control message should not depend on model/tool work. */
export const CONTROL_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Bound only the wait for a short control request. The original durable request
 * remains available for reconciliation; a timeout never submits a second one.
 * Experiment admission and review waiting use request() with their owner signal.
 */
export async function requestControl<T>(
  store: Store,
  researchId: string,
  target: string,
  method: string,
  args: unknown,
  requestId = id(),
  signal?: AbortSignal,
  timeoutMs = CONTROL_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const timeout = new AbortController();
  const cancelTimeout = scheduleTimeout(timeoutMs, () => timeout.abort());
  const waiting = signal
    ? AbortSignal.any([signal, timeout.signal])
    : timeout.signal;
  try {
    return await request<T>(
      store,
      researchId,
      target,
      method,
      args,
      requestId,
      waiting,
    );
  } catch (error) {
    if (
      timeout.signal.aborted &&
      !signal?.aborted &&
      errorCode(error) === "request_cancelled"
    )
      throw Object.assign(
        new Error(
          `Supervisor did not confirm ${method} in time; request ${requestId} remains recorded. Check its outcome before retrying.`,
        ),
        { code: "request_timeout", request_id: requestId },
      );
    throw error;
  } finally {
    cancelTimeout();
  }
}

export async function request<T>(
  store: Store,
  researchId: string,
  target: string,
  method: string,
  args: unknown,
  requestId = id(),
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted)
    fail("Request cancelled before submission", "request_cancelled");
  store.enqueue(researchId, target, method, args, requestId);
  while (true) {
    const r = store.response(requestId);
    if (r?.finished_at !== null && r?.finished_at !== undefined) {
      if (r.error !== null) fail(r.error, r.error_code ?? "internal_error");
      return JSON.parse(r.result ?? "null") as T;
    }
    if (signal?.aborted)
      fail(
        "Request wait cancelled; query the original request ID before retrying",
        "request_cancelled",
      );
    await sleep(75);
  }
}

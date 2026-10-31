import { Store } from "../store/index.js";
import { fail, id, sleep } from "../util.js";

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

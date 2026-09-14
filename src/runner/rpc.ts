import { Store } from "../store/index.js";
import { id, sleep } from "../util.js";
export async function request<T>(
  store: Store,
  researchId: string,
  target: string,
  method: string,
  args: unknown,
  requestId = id(),
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error("Request cancelled before submission");
  store.enqueue(researchId, target, method, args, requestId);
  while (true) {
    const r = store.response(requestId);
    if (r?.finished_at !== null && r?.finished_at !== undefined) {
      if (r.error) throw new Error(r.error);
      return JSON.parse(r.result ?? "null") as T;
    }
    if (signal?.aborted)
      throw new Error(
        "Request wait cancelled; query the original request ID before retrying",
      );
    await sleep(75);
  }
}

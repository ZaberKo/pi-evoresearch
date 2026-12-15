import type { Submit } from "../runner/rpc.js";
import { LLMQueue } from "./queue.js";

/** Supervisor side of the slot protocol. Each launch owns one queue source. */
export class LLMCoordinator {
  private readonly queue: LLMQueue;

  constructor(limit: number | null) {
    this.queue = new LLMQueue(limit);
  }

  counts() {
    return this.queue.counts();
  }

  suspend() {
    this.queue.suspend();
  }

  bindRole(signal: AbortSignal, canRequest: () => boolean, forward: Submit) {
    const slots = this.queue.openSource();
    signal.addEventListener("abort", slots.suspend, { once: true });

    const submit: Submit = async (id, method, args) => {
      // Slot operations bypass business retries. A closing role can still
      // release a slot, but cannot acquire another one.
      if (method === "llm_release") return slots.release(id);
      if (method === "llm_acquire") {
        signal.throwIfAborted();
        return canRequest() ? slots.acquire(id) : false;
      }
      const result = await forward(id, method, args);
      if (method === "api_error") slots.suspend();
      return result;
    };
    return {
      submit,
      close() {
        signal.removeEventListener("abort", slots.suspend);
        slots.close();
      },
    };
  }
}

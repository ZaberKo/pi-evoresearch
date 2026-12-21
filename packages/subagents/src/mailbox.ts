import type { Delivery, Sender } from "./runtime-types.js";

export function notification(d: Delivery) {
  return {
    customType: "subagent." + d.kind,
    content: d.content,
    display: true,
    details: { delivery_id: d.id, from: d.from },
  };
}

/** A waiter can take a message before the next turn. Keep it pending until Pi
 * records the tool result or custom message, including across session switches. */
export class Mailbox {
  private claimed = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(readonly pending: Delivery[]) {}

  push(message: Delivery) {
    this.pending.push(message);
    this.signal();
  }

  signal() {
    for (const listener of [...this.listeners]) listener();
  }

  take(id: string, accept: (d: Delivery) => boolean = () => true) {
    const next = this.pending.find(
      (d) => d.to === id && !this.claimed.has(d.id) && accept(d),
    );
    if (next) this.claimed.add(next.id);
    return next;
  }

  release(id: string) {
    for (const d of this.pending) if (d.to === id) this.claimed.delete(d.id);
  }

  remove(d: Delivery) {
    const index = this.pending.indexOf(d);
    if (index >= 0) this.pending.splice(index, 1);
    this.claimed.delete(d.id);
  }

  recorded(sender: Sender, id: string) {
    const messages = this.pending.filter(
      (d) => d.to === id && this.claimed.has(d.id),
    );
    if (!messages.length) return [];
    const receipts = new Set<string>();
    for (const entry of sender.ctx.sessionManager.getBranch()) {
      const details =
        entry.type === "custom_message"
          ? entry.details
          : entry.type === "message" && entry.message.role === "toolResult"
            ? entry.message.details
            : undefined;
      const receipt = (details as { delivery_id?: string } | undefined)
        ?.delivery_id;
      if (receipt) receipts.add(receipt);
    }
    return messages.filter((d) => receipts.has(d.id));
  }

  wait(
    id: string,
    accepts: (d: Delivery) => boolean,
    keepWaiting: () => boolean,
    seconds: number,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    return new Promise<Delivery | undefined>((resolve) => {
      const finish = (d?: Delivery) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        signal?.removeEventListener("abort", cancel);
        resolve(d);
      };
      const cancel = () => finish();
      const check = () => {
        const d = this.take(id, accepts);
        if (d || !keepWaiting() || seconds === 0) finish(d);
      };
      const timer = setTimeout(cancel, seconds * 1000);
      this.listeners.add(check);
      signal?.addEventListener("abort", cancel, { once: true });
      check();
    });
  }
}

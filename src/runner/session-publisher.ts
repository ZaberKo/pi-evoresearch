import type { SessionRef } from "../protocol/index.js";

/** Publishes durable native session positions; conversation text stays in JSONL. */
export class SessionPublisher {
  private revision = 0;
  private fingerprint = "";
  private scheduled: ReturnType<typeof setImmediate> | undefined;
  private active = false;
  private automatic = true;
  private tail: Promise<boolean> = Promise.resolve(false);

  constructor(
    private readonly options: {
      capture: () => Promise<SessionRef | null>;
      publish: (ref: SessionRef, signal: AbortSignal) => Promise<void>;
      signal: AbortSignal;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Defer until Pi finishes the event callback and appends the native entry. */
  changed(): void {
    this.revision++;
    if (!this.automatic || this.active || this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      void this.flush().catch((error) => {
        this.automatic = false;
        this.options.onError(error);
      });
    });
  }

  /** Force a capture, including direct manager writes, and wait for publication.
   * A cleanup signal can replace a cancelled ordinary signal after queued work drains.
   */
  flush(signal = this.options.signal): Promise<boolean> {
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    const work = this.tail.then(async () => {
      this.active = true;
      try {
        while (true) {
          signal.throwIfAborted();
          const revision = this.revision;
          const ref = await this.options.capture();
          // Pi creates the native file on its first message. A later change
          // retries publication; an empty new session needs no polling.
          if (!ref) {
            if (revision !== this.revision) continue;
            return false;
          }
          const fingerprint = JSON.stringify(ref);
          if (fingerprint !== this.fingerprint) {
            await this.options.publish(ref, signal);
            this.fingerprint = fingerprint;
          }
          if (revision === this.revision) return true;
        }
      } finally {
        this.active = false;
      }
    });
    // A failed ordinary save must not block the bounded final cleanup save.
    this.tail = work.catch(() => false);
    return work;
  }

  /** Cancel scheduled saves and drain any in-flight save before disposing Pi. */
  async stop(): Promise<void> {
    this.automatic = false;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = undefined;
    await this.tail;
  }
}

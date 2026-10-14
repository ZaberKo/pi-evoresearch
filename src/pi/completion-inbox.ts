import type {
  AgentSession,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

type Message = Parameters<AgentSession["sendCustomMessage"]>[0];

/** Deliver persisted completions at final settlement, or wake a normally idle session.
 * Queueing/proposing a message is not acknowledgement: only the session record is.
 */
export class CompletionInbox {
  private preparing = false;
  private readonly inFlight = new Set<string>();
  private outcome: "completed" | "aborted" | "error" | undefined;

  constructor(
    private readonly options: {
      pending: () => string[];
      seen: () => ReadonlySet<string>;
      render: (id: string) => Promise<string>;
      message: (ids: string[], texts: string[]) => Message;
      isClosing: () => boolean;
      hasQueuedMessages: () => boolean;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Normal turn completion permits automatic continuation; cancellation does not. */
  get canWakeAutomatically(): boolean {
    return this.outcome !== "error" && this.outcome !== "aborted";
  }

  private async deliver(
    allowed: () => boolean,
    accept: (message: Message) => void | Promise<void>,
  ): Promise<void> {
    if (this.preparing || this.options.isClosing() || !allowed()) return;
    this.preparing = true;
    let continuation: void | Promise<void> = undefined;
    try {
      const pending = this.options.pending();
      if (!pending.length) return;
      const seen = this.options.seen();
      const batch = pending.filter(
        (id) => !seen.has(id) && !this.inFlight.has(id),
      );
      if (!batch.length) return;
      const texts = await Promise.all(batch.map(this.options.render));
      if (this.options.isClosing() || !allowed()) return;
      // A tool may have returned the final result while the logs were read.
      const nowSeen = this.options.seen();
      const remaining = batch.flatMap((id, index) =>
        nowSeen.has(id) ? [] : [{ id, text: texts[index]! }],
      );
      if (!remaining.length) return;
      const ids = remaining.map((item) => item.id);
      const message = this.options.message(
        ids,
        remaining.map((item) => item.text),
      );
      // Admission can defer acceptance before Pi starts preparing the run.
      // Reserve only this batch so settlement can still deliver newer results.
      for (const id of ids) this.inFlight.add(id);
      const release = () => {
        for (const id of ids) this.inFlight.delete(id);
      };
      try {
        continuation = Promise.resolve(accept(message)).finally(release);
      } catch (error) {
        release();
        throw error;
      }
    } catch (error) {
      this.options.onError(error);
    } finally {
      this.preparing = false;
    }
    await continuation;
  }

  wakeWhenIdle(
    session: Pick<AgentSession, "isIdle" | "sendCustomMessage">,
  ): Promise<void> {
    return this.deliver(
      () =>
        session.isIdle &&
        this.canWakeAutomatically &&
        !this.options.hasQueuedMessages(),
      (message) =>
        session.sendCustomMessage(message, {
          triggerTurn: true,
          deliverAs: "followUp",
        }),
    );
  }

  readonly extension: ExtensionFactory = (pi) => {
    pi.on("turn_end", (event) => {
      this.outcome = event.outcome;
    });
    pi.on("agent_before_settle", async (event, ctx) => {
      const signal = ctx.signal;
      const allowed = () =>
        event.outcome === "completed" &&
        !signal?.aborted &&
        !this.options.hasQueuedMessages();
      let message: Message | undefined;
      await this.deliver(allowed, (prepared) => {
        message = prepared;
      });
      if (!message || this.options.isClosing() || !allowed()) return;
      return {
        entries: [
          ...event.entries,
          { type: "custom_message" as const, ...message },
        ],
        continue: true,
      };
    });
  };
}

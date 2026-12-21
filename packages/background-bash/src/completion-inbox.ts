import type {
  AgentSession,
  SessionManager,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

type Message = Parameters<AgentSession["sendCustomMessage"]>[0];

/** Deliver persisted completions at final settlement, or wake a normally idle session.
 * Queueing/proposing a message is not acknowledgement: only the session record is.
 */
export class CompletionInbox<T> {
  private preparing = false;
  private readonly inFlight = new Set<string>();
  private settled = true;
  private outcome: "completed" | "aborted" | "error" | undefined;

  constructor(
    private readonly options: {
      pending: () => T[];
      id: (item: T) => string;
      seen: () => ReadonlySet<string>;
      render: (item: T) => Promise<string>;
      messages: (batch: { item: T; text: string }[]) => Message[];
      send: (messages: Message[]) => Promise<void>;
      isClosing: () => boolean;
      canDeliver?: () => boolean;
      hasQueuedMessages: () => boolean;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Normal turn completion permits automatic continuation; cancellation does not. */
  get canWakeAutomatically(): boolean {
    return (
      this.settled && this.outcome !== "error" && this.outcome !== "aborted"
    );
  }

  private async deliver(
    allowed: () => boolean,
    accept: (messages: Message[]) => void | Promise<void>,
  ): Promise<void> {
    const permitted = () => (this.options.canDeliver?.() ?? true) && allowed();
    if (this.preparing || this.options.isClosing() || !permitted()) return;
    this.preparing = true;
    let continuation: void | Promise<void> = undefined;
    try {
      const pending = this.options.pending();
      if (!pending.length) return;
      const seen = this.options.seen();
      const batch = pending.filter((item) => {
        const id = this.options.id(item);
        return !seen.has(id) && !this.inFlight.has(id);
      });
      if (!batch.length) return;
      const prepared = await Promise.all(
        batch.map(async (item) => ({
          item,
          text: await this.options.render(item),
        })),
      );
      if (this.options.isClosing() || !permitted()) return;
      // A tool may have delivered a final result during preparation.
      const nowSeen = this.options.seen();
      const remaining = prepared.filter(
        ({ item }) => !nowSeen.has(this.options.id(item)),
      );
      if (!remaining.length) return;
      const ids = remaining.map(({ item }) => this.options.id(item));
      const messages = this.options.messages(remaining);
      // Admission can defer acceptance before Pi starts preparing the run.
      // Reserve only this batch so settlement can still deliver newer results.
      for (const id of ids) this.inFlight.add(id);
      const release = () => {
        for (const id of ids) this.inFlight.delete(id);
      };
      try {
        continuation = Promise.resolve(accept(messages)).finally(release);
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

  wakeWhenIdle(session: Pick<AgentSession, "isIdle">): Promise<void> {
    return this.deliver(
      () =>
        session.isIdle &&
        this.canWakeAutomatically &&
        !this.options.hasQueuedMessages(),
      this.options.send,
    );
  }

  /** Called only at Pi's request boundary, never between a tool call and its result. */
  recordBeforeRequest(
    manager: Pick<SessionManager, "appendCustomMessageEntry">,
  ): Promise<void> {
    return this.deliver(
      () => true,
      (messages) => {
        for (const message of messages)
          manager.appendCustomMessageEntry(
            message.customType,
            message.content,
            message.display,
            message.details,
          );
      },
    );
  }

  readonly extension: ExtensionFactory = (pi) => {
    // Pi reports idle before dispatching agent_settled. Wait for our hook to
    // learn the final abort outcome even if an earlier extension is still busy.
    pi.on("agent_start", () => {
      this.settled = false;
    });
    pi.on("turn_end", (event) => {
      this.outcome = event.outcome;
    });
    pi.on("agent_settled", (event) => {
      if (event.aborted) this.outcome = "aborted";
      this.settled = true;
    });
    pi.on("agent_before_settle", async (event, ctx) => {
      const signal = ctx.signal;
      const allowed = () =>
        event.outcome === "completed" &&
        !signal?.aborted &&
        !this.options.hasQueuedMessages();
      let messages: Message[] | undefined;
      await this.deliver(allowed, (prepared) => {
        messages = prepared;
      });
      if (!messages?.length || this.options.isClosing() || !allowed()) return;
      return {
        entries: [
          ...event.entries,
          ...messages.map((message) => ({
            type: "custom_message" as const,
            ...message,
          })),
        ],
        continue: true,
      };
    });
  };
}

import type {
  AgentSession,
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { InboxMessage } from "../protocol/index.js";

export function inboxMessageIds(manager: SessionManager): Set<string> {
  return new Set(
    manager.getBranch().flatMap((entry) => {
      if (
        entry.type !== "custom_message" ||
        entry.customType !== "evoresearch-inbox"
      )
        return [];
      const ids = (entry.details as { message_ids?: unknown } | undefined)
        ?.message_ids;
      return Array.isArray(ids)
        ? ids.filter((value): value is string => typeof value === "string")
        : [];
    }),
  );
}

export function isWorkerResult(message: InboxMessage): boolean {
  return message.kind === "result" && message.mode === "queue";
}

type ResultMessage = Parameters<AgentSession["sendCustomMessage"]>[0];

/** Deliver completed reports at final settlement, or wake an already idle role. */
export class WorkerInbox {
  private preparing = false;
  private outcome: "completed" | "aborted" | "error" | undefined;

  constructor(
    private readonly options: {
      pending: () => InboxMessage[];
      seen: () => ReadonlySet<string>;
      render: (message: InboxMessage) => Promise<string>;
      isClosing: () => boolean;
      hasQueuedMessages: () => boolean;
      onError: (error: unknown) => void;
    },
  ) {}

  /** Reserve preparation across both entry points, but not the ensuing agent run.
   * Only persisted message IDs count as delivered; a discarded boundary proposal
   * must remain eligible, just like a batch interrupted while reading reports.
   */
  private async deliver(
    allowed: () => boolean,
    accept: (message: ResultMessage) => void | Promise<void>,
  ): Promise<void> {
    if (this.preparing || this.options.isClosing() || !allowed()) return;
    this.preparing = true;
    let continuation: void | Promise<void> = undefined;
    try {
      const seen = this.options.seen();
      const batch = this.options
        .pending()
        .filter(
          (message) => isWorkerResult(message) && !seen.has(message.message_id),
        );
      if (!batch.length) return;
      // Fix the batch before reading reports. Later completions belong to the
      // next settlement check, rather than extending this batch indefinitely.
      const reports = await Promise.all(batch.map(this.options.render));
      if (this.options.isClosing() || !allowed()) return;
      continuation = accept({
        customType: "evoresearch-inbox",
        content: `Completed Worker results (${batch.length}). Consider all results in this batch.\n\n${reports.join("\n\n---\n\n")}`,
        display: true,
        details: {
          kind: "result",
          message_ids: batch.map((item) => item.message_id),
        },
      });
    } catch (error) {
      // Pi isolates extension failures. Also report to the owning runner so it
      // can stop instead of silently leaving unreadable reports in the inbox.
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
        this.outcome !== "error" &&
        this.outcome !== "aborted",
      // No await between the final idle check and starting the native run.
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
        // ctx.hasPendingMessages() only tracks Pi's user-input queues; the
        // Agent queue also includes custom notifications from other plugins.
        !this.options.hasQueuedMessages();
      let message: ResultMessage | undefined;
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

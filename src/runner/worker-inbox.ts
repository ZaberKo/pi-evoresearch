import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionInbox } from "../pi/completion-inbox.js";
import type { InboxMessage } from "../protocol/index.js";

export function inboxMessageIds(
  manager: Pick<SessionManager, "getBranch">,
): Set<string> {
  return new Set(
    manager.getBranch().flatMap((entry) => {
      if (
        entry.type === "custom" &&
        entry.customType === "evoresearch.input_delivery"
      ) {
        const messageId = (entry.data as { message_id?: unknown } | undefined)
          ?.message_id;
        return typeof messageId === "string" ? [messageId] : [];
      }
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

/** Acknowledge only native-recorded messages, after publishing their durable position. */
export async function acknowledgeRecordedMessages(
  pending: InboxMessage[],
  manager: Pick<SessionManager, "getBranch">,
  persist: () => Promise<boolean>,
  acknowledge: (ids: string[]) => Promise<unknown>,
): Promise<ReadonlySet<string>> {
  if (!pending.length) return new Set();
  const seen = inboxMessageIds(manager);
  const ids = pending
    .filter((message) => seen.has(message.message_id))
    .map((message) => message.message_id);
  if (ids.length && (await persist())) await acknowledge(ids);
  return seen;
}

export function isWorkerNotification(message: InboxMessage): boolean {
  return (
    [
      "result",
      "worker_problem",
      "worker_abandoned",
      "worker_cancelled",
    ].includes(message.kind) && message.mode === "queue"
  );
}

/** Research-specific selection and rendering; delivery is shared with shell jobs. */
export class WorkerInbox extends CompletionInbox {
  constructor(options: {
    pending: () => InboxMessage[];
    seen: () => ReadonlySet<string>;
    render: (message: InboxMessage) => Promise<string>;
    isClosing: () => boolean;
    hasQueuedMessages: () => boolean;
    onError: (error: unknown) => void;
  }) {
    super({
      ...options,
      pending: () =>
        options
          .pending()
          .filter(isWorkerNotification)
          .map((m) => m.message_id),
      render: async (id) => {
        const message = options.pending().find((m) => m.message_id === id);
        if (!message) throw new Error("Worker notification disappeared: " + id);
        return options.render(message);
      },
      message: (ids, reports) => ({
        customType: "evoresearch-inbox",
        content: `Worker updates (${ids.length}). Consider these outcomes together.\n\n${reports.join("\n\n---\n\n")}`,
        display: true,
        details: { kind: "worker_updates", message_ids: ids },
      }),
    });
  }
}

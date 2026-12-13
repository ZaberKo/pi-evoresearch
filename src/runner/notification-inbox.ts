import type {
  AgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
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

/** Framework notifications form one model input batch, independently of Pi's queue mode. */
export class NotificationInbox extends CompletionInbox<InboxMessage> {
  constructor(options: {
    pending: () => InboxMessage[];
    seen: () => ReadonlySet<string>;
    render: (message: InboxMessage) => Promise<string>;
    send: (
      messages: Parameters<AgentSession["sendCustomMessage"]>[0][],
    ) => Promise<void>;
    isClosing: () => boolean;
    canDeliver?: () => boolean;
    hasQueuedMessages: () => boolean;
    onError: (error: unknown) => void;
  }) {
    super({
      ...options,
      pending: () =>
        options.pending().filter((message) => message.kind !== "user"),
      id: (message) => message.message_id,
      messages: (batch) => {
        const workers = batch.filter(({ item }) => isWorkerNotification(item));
        const others = batch
          .filter(({ item }) => !isWorkerNotification(item))
          .map(({ item, text }) => ({
            customType: "evoresearch-inbox",
            content: text,
            display: true,
            details: { kind: item.kind, message_ids: [item.message_id] },
          }));
        if (!workers.length) return others;

        const updates = workers.map(({ text }) => text);
        if (workers.length > 1)
          updates.unshift(`Worker updates (${workers.length})`);
        return [
          {
            customType: "evoresearch-inbox",
            content: updates.join("\n\n"),
            display: true,
            details: {
              kind: "worker_updates",
              message_ids: workers.map(({ item }) => item.message_id),
            },
          },
          ...others,
        ];
      },
    });
  }
}

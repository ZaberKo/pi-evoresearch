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
export class NotificationInbox extends CompletionInbox {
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
        options
          .pending()
          .filter((message) => message.kind !== "user")
          .map((m) => m.message_id),
      render: async (id) => {
        const message = options.pending().find((m) => m.message_id === id);
        if (!message) throw new Error("Notification disappeared: " + id);
        return options.render(message);
      },
      messages: (ids, texts) => {
        const records = new Map(
          options.pending().map((m) => [m.message_id, m]),
        );
        const batch = ids.map((id, index) => ({
          message: records.get(id)!,
          text: texts[index]!,
        }));
        const workers = batch.filter(({ message }) =>
          isWorkerNotification(message),
        );
        const others = batch.filter(
          ({ message }) => !isWorkerNotification(message),
        );
        return [
          ...(workers.length
            ? [
                {
                  customType: "evoresearch-inbox",
                  content: `Worker updates (${workers.length}). Consider these outcomes together.\n\n${workers.map(({ text }) => text).join("\n\n---\n\n")}`,
                  display: true,
                  details: {
                    kind: "worker_updates",
                    message_ids: workers.map(
                      ({ message }) => message.message_id,
                    ),
                  },
                },
              ]
            : []),
          ...others.map(({ message, text }) => ({
            customType: "evoresearch-inbox",
            content: text,
            display: true,
            details: { kind: message.kind, message_ids: [message.message_id] },
          })),
        ];
      },
    });
  }
}

import type {
  AgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { CompletionInbox } from "../pi/completion-inbox.js";
import {
  NONTERMINAL_WORKER_STATUSES,
  type InboxMessage,
} from "../protocol/index.js";
import { workerUpdates } from "../roles/worker-output.js";
import type { Store } from "../store/index.js";
import { workersAwaitingCleanup } from "../supervisor/role-runtime.js";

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
        (entry.customType !== "evoresearch.inbox" &&
          entry.customType !== "evoresearch-inbox")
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

/** The outcome and its notice are committed together. Deliver the notice only
 * when the same cleanup check used by launch_worker releases the slot. */
export function pendingResearcherMessages(store: Store, researchId: string) {
  const pending = store.messages(researchId, true);
  if (!pending.some(isWorkerNotification)) return pending;
  const held = new Set(workersAwaitingCleanup(store, researchId));
  if (!held.size) return pending;
  // Live Workers also have pending guards. Their API and review errors must
  // reach the Researcher without waiting for those Workers to exit.
  for (const id of store.workerIds(researchId, NONTERMINAL_WORKER_STATUSES))
    held.delete(id);
  return pending.filter(
    (message) =>
      !message.worker_id ||
      !held.has(message.worker_id) ||
      !isWorkerNotification(message),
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
            customType: "evoresearch.inbox",
            content: text,
            display: true,
            details: { kind: item.kind, message_ids: [item.message_id] },
          }));
        if (!workers.length) return others;

        return [
          {
            customType: "evoresearch.inbox",
            content: workerUpdates(workers),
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

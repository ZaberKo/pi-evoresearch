import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionInbox } from "../pi/completion-inbox.js";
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
          .filter(isWorkerResult)
          .map((m) => m.message_id),
      render: async (id) => {
        const message = options.pending().find((m) => m.message_id === id);
        if (!message) throw new Error("Worker notification disappeared: " + id);
        return options.render(message);
      },
      message: (ids, reports) => ({
        customType: "evoresearch-inbox",
        content: `Completed Worker results (${ids.length}). Consider all results in this batch.\n\n${reports.join("\n\n---\n\n")}`,
        display: true,
        details: { kind: "result", message_ids: ids },
      }),
    });
  }
}

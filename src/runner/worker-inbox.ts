import type {
  AgentSession,
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { InboxMessage } from "../protocol/index.js";
import { errorMessage, id } from "../util.js";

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

/** Queue one wake-up; fix its result batch only when Pi consumes it. */
export class WorkerInbox {
  private wakeId: string | undefined;
  private readonly selected = new Set<string>();

  constructor(
    private readonly options: {
      pending: () => InboxMessage[];
      seen: () => ReadonlySet<string>;
      render: (message: InboxMessage) => Promise<string>;
      isClosing: () => boolean;
      onError: (error: unknown) => void;
    },
  ) {}

  private candidates(): InboxMessage[] {
    const pending = this.options.pending();
    const seen = this.options.seen();
    const ids = new Set(pending.map((message) => message.message_id));
    for (const id of this.selected)
      if (seen.has(id) || !ids.has(id)) this.selected.delete(id);
    return pending.filter(
      (message) =>
        isWorkerResult(message) &&
        !seen.has(message.message_id) &&
        !this.selected.has(message.message_id),
    );
  }

  notification(): Parameters<AgentSession["sendCustomMessage"]>[0] | undefined {
    if (this.options.isClosing() || this.wakeId || !this.candidates().length)
      return undefined;
    this.wakeId = id();
    return {
      customType: "evoresearch-worker-wakeup",
      content: "Worker results are waiting in the research inbox.",
      display: true,
      details: { wake_id: this.wakeId },
    };
  }

  readonly extension: ExtensionFactory = (pi) => {
    pi.on("message_end", async ({ message }) => {
      if (
        !this.wakeId ||
        message.role !== "custom" ||
        message.customType !== "evoresearch-worker-wakeup" ||
        (message.details as { wake_id?: string } | undefined)?.wake_id !==
          this.wakeId
      )
        return;
      // Fix the batch before reading reports. Later completions belong to the
      // next wake-up, even if report loading or another extension takes time.
      let batch: InboxMessage[] = [];
      try {
        if (this.options.isClosing())
          return {
            message: {
              ...message,
              content:
                "This Researcher is closing. Pending Worker results remain in the inbox for its successor.",
            },
          };
        batch = this.candidates();
        for (const item of batch) this.selected.add(item.message_id);
        const reports = await Promise.all(batch.map(this.options.render));
        return {
          message: {
            ...message,
            customType: "evoresearch-inbox",
            content: batch.length
              ? "Completed Worker results (" +
                batch.length +
                "). Consider all results in this batch.\n\n" +
                reports.join("\n\n---\n\n")
              : "The Worker results in this notification have already been delivered.",
            details: {
              kind: "result",
              message_ids: batch.map((item) => item.message_id),
            },
          },
        };
      } catch (error) {
        for (const item of batch) this.selected.delete(item.message_id);
        // Pi reports extension errors without stopping the turn. Surface the
        // failure to the runner as well; do not acknowledge an unrendered batch.
        this.options.onError(error);
        return {
          message: {
            ...message,
            content:
              "Could not load pending Worker results: " + errorMessage(error),
          },
        };
      } finally {
        this.wakeId = undefined;
      }
    });
  };
}

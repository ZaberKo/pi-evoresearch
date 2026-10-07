import type { InboxMessage } from "../protocol/index.js";
import type { ResearchSession } from "../pi/session.js";
import { submitResearchInput } from "../pi/ui.js";
import { errorMessage } from "../util.js";
import { durableSessionReference } from "./lifecycle.js";
import type { SessionPublisher } from "./session-publisher.js";
import {
  acknowledgeRecordedMessages,
  isWorkerNotification,
} from "./worker-inbox.js";

/** Owns ordinary Researcher input delivery; Worker reports use WorkerInbox. */
export class ResearcherInbox {
  private readonly queued = new Set<string>();
  private readonly deliveries = new Set<Promise<unknown>>();

  constructor(
    private readonly options: {
      handle: ResearchSession;
      publisher: SessionPublisher;
      acknowledge: (ids: string[]) => Promise<unknown>;
      isClosing: () => boolean;
      signal: AbortSignal;
      onError: (error: unknown) => void;
    },
  ) {}

  async deliver(pending: InboxMessage[]): Promise<void> {
    const { handle, publisher, acknowledge } = this.options;
    const seen = await acknowledgeRecordedMessages(
      pending,
      handle.manager,
      () => publisher.flush(),
      async (ids) => {
        await acknowledge(ids);
        for (const id of ids) this.queued.delete(id);
      },
    );
    for (const message of pending) {
      // Refresh acknowledges recorded input but leaves undelivered input for
      // the successor. Worker reports have their own settle-time delivery.
      if (
        seen.has(message.message_id) ||
        this.options.isClosing() ||
        isWorkerNotification(message) ||
        this.queued.has(message.message_id)
      )
        continue;
      if (message.kind === "user") {
        // Pi creates the JSONL at its first user/assistant message. Never
        // dispatch a command before its delivery attempt can be persisted.
        if (!(await durableSessionReference(handle.manager))) continue;
        handle.manager.appendCustomEntry("evoresearch.input_delivery", {
          message_id: message.message_id,
          text: message.text,
          mode: message.mode,
        });
        if (!(await publisher.flush()))
          throw new Error(
            "Cannot dispatch input before its native session is durable",
          );
        // Commands may close this Researcher. Acknowledge the durable attempt
        // first so a successor cannot accidentally execute it again.
        await acknowledge([message.message_id]);
        this.queued.add(message.message_id);
        this.track(
          submitResearchInput(handle, message.text, message.mode).catch(
            async (error) => {
              if (this.options.signal.aborted) return;
              await handle.sendCustomMessage({
                customType: "evoresearch-input-error",
                content: "Input was not completed: " + errorMessage(error),
                display: true,
                details: { message_id: message.message_id },
              });
            },
          ),
        );
      } else {
        this.queued.add(message.message_id);
        this.track(
          handle.sendCustomMessage(
            {
              customType: "evoresearch-inbox",
              content: message.text,
              display: true,
              details: {
                message_ids: [message.message_id],
                kind: message.kind,
              },
            },
            {
              triggerTurn: true,
              deliverAs: message.mode === "steer" ? "steer" : "followUp",
            },
          ),
        );
        publisher.changed();
      }
    }
  }

  async drain(): Promise<void> {
    await Promise.all(this.deliveries);
  }

  private track(work: Promise<unknown>): void {
    const delivery = work.catch(this.options.onError).finally(() => {
      this.options.publisher.changed();
      this.deliveries.delete(delivery);
    });
    this.deliveries.add(delivery);
  }
}

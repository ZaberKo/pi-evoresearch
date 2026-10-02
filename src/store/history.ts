import type {
  Research,
  Worker,
  Review,
  Evaluation,
  InboxMessage,
  ResearchEvent,
  Snapshot,
} from "../protocol/index.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import { applyChangesInPlace } from "./changes.js";

// SQLite uses binary ID ordering, not locale-dependent ordering.
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** One reconstruction owns its entire state. It is never reused after publication. */
export class HistoryState {
  private research: Research | undefined;
  private workers = new Map<string, Worker>();
  private reviews = new Map<string, Review>();
  private evaluations = new Map<string, Evaluation>();
  private messages = new Map<string, InboxMessage>();
  private seq = 0;

  apply(event: Pick<ResearchEvent, "seq" | "effects">): void {
    if (event.seq !== this.seq + 1) fail("Incomplete research event history");
    if (event.effects.research)
      this.research = applyChangesInPlace(
        this.research,
        event.effects.research.changes,
      );
    for (const [kind, records] of [
      ["worker", this.workers],
      ["review", this.reviews],
      ["evaluation", this.evaluations],
      ["message", this.messages],
    ] as const) {
      const effect = event.effects[kind];
      if (effect) {
        const entities: Map<
          string,
          Worker | Review | Evaluation | InboxMessage
        > = records;
        entities.set(
          effect.entity_id,
          applyChangesInPlace(entities.get(effect.entity_id), effect.changes),
        );
      }
    }
    this.seq = event.seq;
  }

  snapshot(seq: number): Omit<Snapshot, "timing"> {
    if (!this.research || this.seq !== seq) fail("History unavailable");
    this.research.state_version = seq;
    return {
      research: this.research,
      task: researchTask(this.research),
      workers: [...this.workers.values()].sort(
        (a, b) =>
          a.created_at - b.created_at || compareIds(a.worker_id, b.worker_id),
      ),
      reviews: [...this.reviews.values()],
      evaluations: [...this.evaluations.values()],
      messages: [...this.messages.values()].sort(
        (a, b) =>
          a.created_at - b.created_at || compareIds(a.message_id, b.message_id),
      ),
      as_of_seq: seq,
      llm: {
        active: null,
        queued: null,
        limit: this.research.config.effective.llm.max_concurrent_requests,
      },
    };
  }
}

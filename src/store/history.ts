import type {
  Research,
  Worker,
  Review,
  Evaluation,
  InboxMessage,
  ResearchEvent,
  Snapshot,
  SessionRef,
  JsonChange,
} from "../protocol/index.js";
import { researchTask } from "../task/index.js";
import { fail } from "../util.js";
import { applyChangesInPlace } from "./changes.js";

// SQLite uses binary ID ordering, not locale-dependent ordering.
const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class HistoryState {
  private research: Research | undefined;
  private workers = new Map<string, Worker>();
  private reviews = new Map<string, Review>();
  private evaluations = new Map<string, Evaluation>();
  private messages = new Map<string, InboxMessage>();
  private seq = 0;

  constructor(private readonly shared = false) {}

  /** Continue from a checkpoint. Its entries are shared read-only. */
  fork(): HistoryState {
    const next = new HistoryState(true);
    next.research = this.research;
    next.workers = new Map(this.workers);
    next.reviews = new Map(this.reviews);
    next.evaluations = new Map(this.evaluations);
    next.messages = new Map(this.messages);
    next.seq = this.seq;
    return next;
  }

  private update<T>(before: T | undefined, changes: JsonChange[]): T {
    return applyChangesInPlace(
      this.shared && changes[0]?.path.length ? structuredClone(before) : before,
      changes,
    );
  }

  apply(event: Pick<ResearchEvent, "seq" | "effects">): void {
    if (event.seq !== this.seq + 1) fail("Incomplete research event history");
    if (event.effects.research)
      this.research = this.update(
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
          this.update(entities.get(effect.entity_id), effect.changes),
        );
      }
    }
    this.seq = event.seq;
  }

  snapshot(seq: number): Omit<Snapshot, "timing"> {
    if (!this.research || this.seq !== seq) fail("History unavailable");
    return {
      research: { ...this.research, state_version: seq },
      task: researchTask(this.research),
      workers: [...this.workers.values()].sort(
        (a, b) =>
          a.created_at - b.created_at || compareIds(a.worker_id, b.worker_id),
      ),
      reviews: [...this.reviews.values()],
      evaluations: [...this.evaluations.values()],
      // Map updates retain each message's first event position, matching inbox rowid order.
      messages: [...this.messages.values()],
      as_of_seq: seq,
      llm: {
        active: null,
        queued: null,
        limit: this.research.config.effective.llm.max_concurrent_requests,
      },
    };
  }
}

/** Native accounting prefixes survive replacement of a role's current session.
 * Project only reference changes; replaying usage does not need result artifacts,
 * assignments or the rest of the research state.
 */
export class SessionReferenceHistory {
  private current = new Map<string, SessionRef | null>();
  private sessions = new Map<string, { seq: number; ref: SessionRef }[]>();
  sequence = 0;

  apply(event: Pick<ResearchEvent, "seq" | "effects">): void {
    if (event.seq !== this.sequence + 1)
      fail("Incomplete research event history");
    for (const kind of ["research", "worker", "review"] as const) {
      const effect = event.effects[kind];
      if (!effect) continue;
      const field = kind === "research" ? "researcher_session" : "session";
      const changes = effect.changes.filter(
        (change) => !change.path.length || change.path[0] === field,
      );
      if (!changes.length) continue;
      const key = `${kind}:${effect.entity_id}`;
      let ref = this.current.get(key) ?? null;
      for (const change of changes) {
        if (!change.path.length) {
          const value =
            change.operation === "set"
              ? (change.value as Record<string, unknown>)[field]
              : null;
          ref = value ? structuredClone(value as SessionRef) : null;
        } else if (change.path[0] === field) {
          ref =
            applyChangesInPlace(ref, [
              { ...change, path: change.path.slice(1) },
            ]) ?? null;
        }
      }
      this.current.set(key, ref);
      if (!ref) continue;
      this.remember(ref, event.seq);
    }
    if (event.effects.usage_session)
      this.remember(event.effects.usage_session, event.seq);
    this.sequence = event.seq;
  }

  private remember(ref: SessionRef, seq: number): void {
    const revisions = this.sessions.get(ref.session_id) ?? [];
    if (JSON.stringify(revisions.at(-1)?.ref) !== JSON.stringify(ref))
      revisions.push({ seq, ref: structuredClone(ref) });
    this.sessions.set(ref.session_id, revisions);
  }

  references(asOf: number): SessionRef[] {
    return [...this.sessions.values()].flatMap((revisions) => {
      const revision = revisions.findLast((item) => item.seq <= asOf);
      return revision ? [structuredClone(revision.ref)] : [];
    });
  }
}

import { and, eq, sql } from "drizzle-orm";
import type {
  Evaluation,
  Research,
  Review,
  SessionRef,
  Worker,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { events } from "../store/schema.js";

export type FixtureEvent = {
  at: number;
  type: string;
  worker?: Worker;
  launched?: boolean;
  review?: Review;
  evaluation?: Evaluation;
  researcherSession?: SessionRef;
};

export type RecordFixtureEvent = (event: FixtureEvent) => void;
export type FixtureInterval = { start: number; end: number | null };

export function fixtureRandom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export function fixtureDuration(
  random: () => number,
  minSeconds: number,
  maxSeconds: number,
) {
  return Math.round(1000 * (minSeconds + random() * (maxSeconds - minSeconds)));
}

/** Persist on the simulated clock so the event cursor and entity timestamps agree. */
export function writeFixtureTimeline(
  store: Store,
  research: Research,
  timeline: Iterable<FixtureEvent>,
) {
  const researchId = research.research_id;
  const stamp = store.orm
    .update(events)
    .set({ created_at: sql`${sql.placeholder("time")}` })
    .where(
      and(
        eq(events.research_id, researchId),
        eq(events.seq, sql.placeholder("seq")),
      ),
    )
    .prepare();
  store.batch((mutate) => {
    let previous = research.created_at;
    let lastSeq = 1;
    stamp.run({ seq: lastSeq, time: previous });
    for (const event of timeline) {
      if (event.at < previous)
        throw new Error("Fixture timeline is out of order");
      const { seq } = mutate(researchId, event.type, (m) => {
        if (event.launched) m.research.worker_launches++;
        if (event.researcherSession) {
          m.research.researcher_session = event.researcherSession;
          m.research.researcher_status = "running";
        }
        if (event.worker) store.saveWorker(m, event.worker);
        if (event.review) store.saveReview(m, event.review);
        if (event.evaluation) store.saveEvaluation(m, event.evaluation);
      });
      if (seq !== lastSeq) {
        stamp.run({ seq, time: event.at });
        lastSeq = seq;
      }
      previous = event.at;
    }
  });
}

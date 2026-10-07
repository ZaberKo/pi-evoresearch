import { expect, it } from "vitest";
import type { ResearchEvent, SessionRef } from "../../src/protocol/index.js";
import { changesBetween } from "../../src/store/changes.js";
import { SessionReferenceHistory } from "../../src/store/history.js";

const ref = (sessionId: string, entry: string): SessionRef => ({
  session_id: sessionId,
  file_path: `/sessions/${sessionId}.jsonl`,
  leaf_id: entry,
  last_entry_id: entry,
  branch_hash: "a".repeat(64),
});

it("retains exact prefixes of every role, including replaced and cleared sessions", () => {
  const history = new SessionReferenceHistory();
  const update = (
    kind: "research" | "worker" | "review",
    id: string,
    before: unknown,
    after: unknown,
  ) => {
    const event: Pick<ResearchEvent, "seq" | "effects"> = {
      seq: history.sequence + 1,
      effects: {
        [kind]: { entity_id: id, changes: changesBetween(before, after) },
      },
    };
    history.apply(event);
    return event.seq;
  };
  const initial = { researcher_session: ref("researcher", "r1") };
  update("research", "research", undefined, initial);
  const worker = { session: ref("worker", "w1") };
  update("worker", "worker", undefined, worker);
  const review = { session: ref("reviewer", "v1") };
  update("review", "review", undefined, review);
  const next = { researcher_session: ref("researcher", "r2") };
  update("research", "research", initial, next);
  const replaced = { researcher_session: ref("replacement", "r3") };
  update("research", "research", next, replaced);
  update("worker", "worker", worker, { session: null });
  update("review", "review", review, { session: ref("reviewer", "v2") });
  expect(history.references(1)).toEqual([initial.researcher_session]);
  expect(history.references(4)).toEqual([
    next.researcher_session,
    worker.session,
    review.session,
  ]);
  expect(history.references(7)).toEqual([
    next.researcher_session,
    worker.session,
    ref("reviewer", "v2"),
    replaced.researcher_session,
  ]);
  // The caller owns its returned values and cannot change cached past prefixes.
  history.references(4)[0]!.last_entry_id = "changed";
  expect(history.references(1)).toEqual([initial.researcher_session]);
  expect(history.references(4)[0]!.last_entry_id).toBe("r2");
});

it("keeps accounting progress in a reused session when the usable context stays unchanged", () => {
  const history = new SessionReferenceHistory();
  const source = ref("researcher", "usable");
  const diagnostic = ref("researcher", "failed-initialization");
  history.apply({
    seq: 1,
    effects: {
      research: {
        entity_id: "research",
        changes: changesBetween(undefined, {
          researcher_session: source,
          researcher_status: "starting",
        }),
      },
    },
  });
  history.apply({ seq: 2, effects: { usage_session: diagnostic } });
  history.apply({
    seq: 3,
    effects: {
      research: {
        entity_id: "research",
        changes: changesBetween(
          { researcher_status: "starting" },
          { researcher_status: "failed" },
        ),
      },
    },
  });
  expect(history.references(1)).toEqual([source]);
  expect(history.references(2)).toEqual([diagnostic]);
  expect(history.references(3)).toEqual([diagnostic]);
});

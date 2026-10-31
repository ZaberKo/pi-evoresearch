import { expect, it } from "vitest";
import { supervisorFixture } from "../support/supervisor.js";

it("reads messages in insertion order despite equal timestamps, clock rollback and acknowledgement updates", async () => {
  const { store, s } = await supervisorFixture();
  for (const [message_id, created_at] of [
    ["z-first", 100],
    ["a-second", 100],
    ["b-third", 50],
  ] as const)
    store.mutate(s.research_id, "message", (m) =>
      store.saveMessage(m, {
        research_id: s.research_id,
        message_id,
        role: "researcher",
        worker_id: null,
        kind: "pause",
        text: message_id,
        mode: "queue",
        created_at,
        acknowledged_at: null,
      }),
    );
  const messages = store.messages(s.research_id, true);
  expect(messages.map((m) => m.message_id)).toEqual([
    "z-first",
    "a-second",
    "b-third",
  ]);
  const original = store.snapshot(
    s.research_id,
    store.getResearch(s.research_id).state_version,
  );
  store.mutate(s.research_id, "acknowledge", (m) =>
    store.saveMessage(m, { ...messages[1]!, acknowledged_at: 110 }),
  );
  expect(store.messages(s.research_id, true).map((m) => m.message_id)).toEqual([
    "z-first",
    "b-third",
  ]);
  expect(store.messages(s.research_id).map((m) => m.message_id)).toEqual([
    "z-first",
    "a-second",
    "b-third",
  ]);
  expect(store.snapshot(s.research_id, original.as_of_seq).messages).toEqual(
    original.messages,
  );
});

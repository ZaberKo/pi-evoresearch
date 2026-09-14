import { expect, it } from "vitest";
import { facts } from "../src/roles/prompts.js";
import type { Snapshot } from "../src/protocol/index.js";
it("protects every active Worker and unacknowledged message even without task population limits", () => {
  const snapshot = {
    as_of_seq: 900,
    research: {
      research_id: "research",
      status: "running",
      pause_reason: null,
      accepted_proposals: 200,
      limits: { max_workers: null },
    },
    workers: Array.from({ length: 200 }, (_, i) => ({
      worker_id: "worker-" + i,
      parent_worker_id: null,
      status: "running",
      assignment_title: "Proposal " + i,
      metrics: null,
    })),
    messages: Array.from({ length: 60 }, (_, i) => ({
      message_id: "message-" + i,
      worker_id: "worker-" + i,
      kind: "result",
      text: "Unprocessed evidence " + i,
      acknowledged_at: null,
    })),
  } as unknown as Snapshot;
  const preserved = JSON.parse(facts(snapshot));
  expect(preserved.workers).toHaveLength(200);
  expect(preserved.pending_messages).toHaveLength(60);
  expect(preserved.workers.at(-1).worker_id).toBe("worker-199");
  expect(preserved.pending_messages.at(-1).text).toBe(
    "Unprocessed evidence 59",
  );
});

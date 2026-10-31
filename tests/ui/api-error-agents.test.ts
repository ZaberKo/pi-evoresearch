import { expect, it } from "vitest";
import { activeAgents, workerStatus } from "../../src/ui/agents.js";
import type { Snapshot } from "../../src/protocol/index.js";

it("keeps API-error Workers and Reviews active without hiding the error behind an experiment queue", () => {
  const snapshot = {
    research: { researcher_status: "idle" },
    workers: [
      {
        worker_id: "worker",
        status: "api_error",
        description: "Still owns its work",
      },
    ],
    reviews: [
      { worker_id: "worker", review_id: "review", status: "api_error" },
    ],
    evaluation_queue: ["worker"],
  } as unknown as Snapshot;
  const nodes = activeAgents(snapshot);
  expect(nodes.map((node) => [node.target, node.status])).toEqual([
    ["researcher", "idle"],
    ["worker", "api_error"],
    ["reviewer:worker", "api_error"],
  ]);
  expect(workerStatus(snapshot, snapshot.workers[0]!)).toBe("api_error");
});

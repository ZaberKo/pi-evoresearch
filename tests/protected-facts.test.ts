import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { expect, it } from "vitest";
import {
  facts,
  researcherMemory,
  roleTaskContext,
} from "../src/roles/prompts.js";
import type { Snapshot } from "../src/protocol/index.js";
it("protects every active Worker and unacknowledged message even without task population limits", () => {
  const snapshot = {
    as_of_seq: 900,
    research: {
      research_id: "research",
      status: "running",
      pause_reason: null,
      worker_launches: 200,
      limits: { max_workers: null },
    },
    workers: Array.from({ length: 200 }, (_, i) => ({
      worker_id: "worker-" + i,
      parent_worker_id: null,
      status: "running",
      description: "Explore the assigned research direction",
      assignment: {
        file_path: "/worktrees/worker-" + i + "/assignment.md",
        content: "Evaluate proposal " + i,
      },
      result: null,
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

it("Researcher memory contains only file references and in-progress Worker summaries", () => {
  const research = {
    directory: "/research",
    research_instructions: {
      file_path: "/project/custom.md",
      content: "SECRET FULL MARKDOWN",
    },
    research_specification: {
      file_path: "/project/custom_spec.json",
      content: "SECRET SPEC",
    },
  } as unknown as Snapshot["research"];
  const snapshot = {
    research,
    workers: [
      {
        worker_id: "active",
        description: "Try cache",
        status: "running",
        assignment: { content: "FULL ASSIGNMENT" },
      },
      { worker_id: "queued", description: "Try batching", status: "queued" },
      {
        worker_id: "done",
        description: "Old completed proposal",
        status: "completed",
      },
      {
        worker_id: "failed",
        description: "Old failed proposal",
        status: "failed",
      },
    ],
    messages: [{ text: "PENDING NOTIFICATION" }],
  } as unknown as Snapshot;
  // Use the ordinary persisted task fixture so repository metadata remains valid.
  Object.assign(
    research,
    researchFixtureDocuments({
      repo: "/project",
      path: "/project/custom.md",
      raw: "SECRET FULL MARKDOWN",
    }),
  );
  const memory = researcherMemory(snapshot);
  expect(memory).toContain('"worker_id":"active"');
  expect(memory).toContain('"worker_id":"queued"');
  for (const text of [
    "SECRET FULL MARKDOWN",
    "FULL ASSIGNMENT",
    "PENDING NOTIFICATION",
    "Old completed",
    "Old failed",
  ])
    expect(memory).not.toContain(text);
  const initial = roleTaskContext("researcher", research);
  expect(initial).toContain(research.research_instructions.file_path);
  expect(initial).not.toContain("SECRET FULL MARKDOWN");
  expect(initial).not.toContain('"worker_id"');
});

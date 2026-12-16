import { it, expect, vi } from "vitest";
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { useServiceFixture, passReview } from "../support/service.js";

const { serviceFixture } = useServiceFixture();

it("acknowledges only the requested inbox IDs and tolerates repeated delivery", async () => {
  const f = await serviceFixture();
  const first = f.service.message("First", "queue", "first").result.message_id;
  const second = f.service.message("Second", "queue", "second").result
    .message_id;
  const scan = vi.spyOn(f.db, "messages");
  f.service.acknowledge([first, "missing"], f.actor, "ack");
  const seq = f.service.research().state_version;
  f.service.acknowledge([first], f.actor, "retry");
  expect(f.service.research().state_version).toBe(seq);
  expect(scan).not.toHaveBeenCalled();
  expect(f.db.message(f.s.research_id, first)?.acknowledged_at).toBeTypeOf(
    "number",
  );
  expect(f.db.message(f.s.research_id, second)?.acknowledged_at).toBeNull();
  expect(f.db.message("other", first)).toBeUndefined();
});

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
) {
  await passReview(
    f,
    "execution-review-" + f.db.reviews(f.s.research_id).length,
  );
  const result = await f.service.beginEvaluation(
    f.w.worker_id,
    "node src/model.js",
    "run-1",
  );
  const e = result.result;
  f.service.evaluationProcess(
    e.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(e.output_directory, { recursive: true });
  await writeFile(e.log_path, "");
  await writeFile(
    join(e.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: ["stable", true] },
    }),
  );
  const finished = await f.service.finishEvaluation(
    e.evaluation_id,
    0,
    null,
    "finish-1",
  );
  return finished.result;
}

it("replaces the latest refresh handoff and returns only its path", async () => {
  const f = await serviceFixture();
  const handoff = "# Handoff\r\n\r\nWorker " + f.w.worker_id + " is running.";
  const first = await f.service.refresh(handoff, "refresh-1", f.actor);
  expect(first.result).toEqual({
    handoff_path: "researcher_handoff.md",
  });
  const saved = await readFile(
    join(f.s.directory, first.result.handoff_path),
    "utf8",
  );
  expect(saved).toBe("# Handoff\n\nWorker " + f.w.worker_id + " is running.\n");
  expect(f.db.getResearch(f.s.research_id).researcher_status).toBe("idle");
  expect(f.db.messages(f.s.research_id, true)).toHaveLength(0);
  expect(
    f.db.metadata("researcher_context:" + f.s.research_id),
  ).toBeUndefined();
  const replay = await f.service.refresh(handoff, "refresh-1", f.actor);
  expect(replay.result).toEqual(first.result);
  f.service.completeRefresh("refresh-1");
  const successor = { ...f.actor };
  const second = await f.service.refresh(
    "# Latest conclusions",
    "refresh-2",
    successor,
  );
  expect(second.result).toEqual(first.result);
  expect(
    await readFile(join(f.s.directory, second.result.handoff_path), "utf8"),
  ).toBe("# Latest conclusions\n");
  expect(
    (await readdir(f.s.directory)).filter((name) => name.includes("handoff")),
  ).toEqual(["researcher_handoff.md"]);
  const pending = f.db
    .messages(f.s.research_id, true)
    .filter((m) => m.kind === "handoff");
  expect(pending).toHaveLength(0);
});

it.each([
  ["empty", ""],
  ["whitespace", "   \n"],
  ["long", "# Handoff\n" + "evidence ".repeat(5000)],
])(
  "accepts a %s refresh handoff without a content-length gate",
  async (label, handoff) => {
    const f = await serviceFixture();
    const accepted = await f.service.refresh(
      handoff!,
      "refresh-" + label,
      f.actor,
    );
    const saved = await readFile(
      join(f.s.directory, accepted.result.handoff_path),
      "utf8",
    );
    expect(saved).toBe(handoff!.replace(/\r\n/g, "\n").replace(/\n?$/, "\n"));
    expect(
      f.db.messages(f.s.research_id, true).filter((m) => m.kind === "handoff"),
    ).toHaveLength(0);
  },
);

it("queues a Worker result during refresh for the same Researcher without waiting for the Worker", async () => {
  const f = await serviceFixture();
  await successfulExecution(f);
  const before = f.db.worker(f.s.research_id, f.w.worker_id);
  await f.service.refresh(
    "# Continue the current research",
    "refresh-while-running",
    f.actor,
  );
  expect(f.service.research().researcher_status).toBe("idle");
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toEqual(before);
  expect(before.status).toBe("running");

  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await f.service.complete(
    f.w.worker_id,
    "# Measured result",
    session,
    "complete-during-refresh",
    "completed",
  );
  f.service.closeWorker(f.w.worker_id, session, "close-during-refresh");
  expect(f.service.research().researcher_status).toBe("idle");
  const notice = f.db
    .messages(f.s.research_id, true)
    .find((m) => m.kind === "result")!;
  expect(notice).toMatchObject({
    worker_id: f.w.worker_id,
    mode: "queue",
    acknowledged_at: null,
  });

  f.service.completeRefresh("refresh-while-running");
  expect(f.db.messages(f.s.research_id, true)).toContainEqual(notice);
  const successor = { ...f.actor };
  f.service.acknowledge(
    [notice.message_id],
    successor,
    "successor-received-result",
  );
  expect(
    f.db
      .messages(f.s.research_id, true)
      .some((m) => m.message_id === notice.message_id),
  ).toBe(false);
});

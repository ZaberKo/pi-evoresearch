import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { it, expect, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { reference } from "../../src/pi/context.js";
import { Supervisor } from "../../src/supervisor/main.js";
import {
  useServiceFixture,
  bindWorker,
  dispatch,
  acceptReview,
  passReview,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();

async function reportFixture() {
  const f = await serviceFixture();
  await successfulExecution(f);
  const reportPath = experimentRelativePath(f.w) + "/report.md";
  const report = "Full experiment completed.";

  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "native",
    leaf_id: "result",
    last_entry_id: "result",
    branch_hash: "0".repeat(64),
  };
  return { ...f, reportPath, report, session };
}

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
) {
  await passReview(f);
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

it("rejects completion when a later review requests implementation changes", async () => {
  const f = await reportFixture();
  const candidate = await f.service.validateWorker(f.w.worker_id);
  patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
  await acceptReview(
    f,
    f.w.worker_id,
    {
      ...candidate,
      reviewed_commit: candidate.commit,

      decision: "changes_requested",

      feedback: "The assignment is not fully implemented",
      session: null,
    },
    "review-rejected",
  );
  await expect(
    f.service.complete(
      f.w.worker_id,
      f.report,
      f.session,
      "complete-after-rejection",
      "completed",
    ),
  ).rejects.toThrow("The review of this implementation requests changes");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
});

it("returns a Reviewer failure without adding a completion approval gate", async () => {
  const f = await reportFixture();
  const actor = await bindWorker(f);
  const supervisor = new Supervisor(f.db, f.s.research_id, {
    runRole: async () => {
      throw new Error("Review provider unavailable");
    },
  });
  const requestId = "failed-rereview";
  f.db.enqueue(
    f.s.research_id,
    "supervisor",
    "request_review",
    { actor },
    requestId,
  );
  try {
    await dispatch(supervisor, requestId, "request_review", { actor });
    await vi.waitFor(() => {
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(
        "running",
      );
      expect(f.db.response(requestId)?.error).toBe(
        "Review provider unavailable",
      );
      expect(
        f.db.reviews(f.s.research_id).find((r) => r.review_id === requestId),
      ).toMatchObject({
        status: "failed",
        decision: null,
        feedback: "",
        last_error: { message: "Review provider unavailable" },
        finished_at: expect.any(Number),
      });
    });
    await expect(
      f.service.complete(
        f.w.worker_id,
        f.report,
        f.session,
        "complete-after-failed-review",
        "completed",
      ),
    ).resolves.toMatchObject({ result: { worker_id: f.w.worker_id } });
    expect(
      f.db.worker(f.s.research_id, f.w.worker_id).final_commit,
    ).toBeTruthy();
  } finally {
    supervisor.stop();
  }
});

it("terminates the Worker after a completion commit fails", async () => {
  const f = await serviceFixture();
  await successfulExecution(f);
  const actor = await bindWorker(f);
  const supervisor = new Supervisor(f.db, f.s.research_id);
  const controller = new AbortController();
  (supervisor as unknown as { roles: Map<string, unknown> }).roles.set(
    actor.nonce!,
    { controller },
  );
  const sessions = join(f.root, "agent", "sessions");
  const manager = SessionManager.create(f.w.worktree_path, sessions);
  manager.appendMessage({
    role: "user",
    content: "Finish",
    timestamp: Date.now(),
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Finished" }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const commands = await import("../../src/resources/commands.js");
  const execute = commands.executeCommand;
  const spy = vi
    .spyOn(commands, "executeCommand")
    .mockImplementation((...args) => {
      if (args[0] === "git" && args[1]?.includes("commit"))
        return Promise.reject(new Error("Git commit failed"));
      return execute(...args);
    });
  try {
    await expect(
      dispatch(supervisor, "complete-failure", "complete", {
        actor,
        session: reference(manager),
        report: "Measured result",
        status: "completed",
      }),
    ).rejects.toThrow("Git commit failed");
  } finally {
    spy.mockRestore();
  }
  expect(controller.signal.aborted).toBe(true);
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "failed",
    final_commit: null,
  });
  expect(f.db.messages(f.s.research_id).some((m) => m.kind === "result")).toBe(
    false,
  );
});

it("completes after saving run files without requiring approval of that new commit", async () => {
  const f = await reportFixture();
  const candidate = await f.service.validateWorker(f.w.worker_id);
  const reviews = f.db.reviews(f.s.research_id);
  expect(
    reviews.some((review) => review.reviewed_commit === candidate.commit),
  ).toBe(false);
  await expect(
    f.service.complete(
      f.w.worker_id,
      f.report,
      f.session,
      "complete-after-saving-runs",
      "completed",
    ),
  ).resolves.toMatchObject({ result: { worker_id: f.w.worker_id } });
  expect(f.db.reviews(f.s.research_id)).toEqual(reviews);
});

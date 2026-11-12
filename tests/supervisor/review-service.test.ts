import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { it, expect } from "vitest";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { head } from "../../src/git.js";

import { git } from "../support/git.js";
import {
  useServiceFixture,
  passReview,
  acceptReview,
  measuredRun,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();
const deliverySession = {
  file_path: "/native/worker.jsonl",
  session_id: "worker",
  leaf_id: "last",
  last_entry_id: "last",
  branch_hash: "0".repeat(64),
};

it("records repeated feedback verbatim without classifying it or closing the Worker", async () => {
  const f = await serviceFixture();
  for (const feedback of ["Fix the implementation", "needs_decision", "pass"]) {
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
    const candidate = await f.service.validateWorker(f.w.worker_id);
    await acceptReview(
      f,
      f.w.worker_id,
      {
        reviewed_commit: candidate.commit,

        decision: "approved",

        feedback,
        session: null,
      },
      "review-" + feedback,
    );
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.reviews(f.s.research_id, f.w.worker_id).at(-1)?.feedback).toBe(
      feedback,
    );
  }
  expect(f.db.messages(f.s.research_id)).toHaveLength(0);
});

it("repairs a failed run within the same Worker and reviews changed code before retrying", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "failed-execution",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(
    join(failed.output_directory, "metrics.json"),
    '{"primary":{"loss":0},"auxiliary":{}}',
  );
  await f.service.finishEvaluation(
    failed.evaluation_id,
    1,
    "runtime error",
    "failed-finish",
  );
  expect(f.db.evaluation(f.s.research_id, failed.evaluation_id)).toMatchObject({
    status: "failed",
    metrics: null,
    output_commit: expect.any(String),
    archive_error: null,
  });
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    'console.log("repaired");\n',
  );
  git(f.w.worktree_path, "add", ".");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "repair implementation");
  await passReview(f, "repair-review");
  const retry = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "repaired-execution",
    )
  ).result;
  expect(retry.run_number).toBe(2);
  expect(retry.code_commit).not.toBe(failed.code_commit);
  f.service.evaluationProcess(
    retry.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(retry.output_directory);
  await writeFile(retry.log_path, "Recovered run\n");
  await writeFile(
    join(retry.output_directory, "metrics.json"),
    '{"primary":{"loss":0.4},"auxiliary":{"observation":"Recovered after repair"}}',
  );
  await f.service.finishEvaluation(
    retry.evaluation_id,
    0,
    null,
    "repaired-finish",
  );
  await f.service.complete(
    f.w.worker_id,
    "run-1 failed; run-2 succeeded on repaired code.",
    {
      file_path: "/native/worker.jsonl",
      session_id: "native",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    },
    "recovered-result",
    "completed",
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).result?.primary.loss).toBe(
    0.4,
  );
  expect(
    f.db.worker(f.s.research_id, f.w.worker_id).result!.selected_runs,
  ).toEqual([2]);
  expect(f.db.evaluation(f.s.research_id, failed.evaluation_id).status).toBe(
    "failed",
  );
});

it("rejects empty feedback and prevents experiments while a review is still running", async () => {
  const f = await serviceFixture();
  patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.validateWorker(f.w.worker_id);
  await expect(
    acceptReview(
      f,
      f.w.worker_id,
      {
        reviewed_commit: candidate.commit,

        decision: "approved",

        feedback: "  ",
        session: null,
      },
      "invalid-pass",
    ),
  ).rejects.toThrow("empty or invalid feedback");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("reviewing");
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "node src/model.js",
      "not-reviewed",
    ),
  ).rejects.toThrow();
  const accepted = await f.service.acceptReview(
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,

      decision: "approved",

      feedback: "Grounded feedback",
      session: null,
    },
    "grounded-pass",
    "invalid-pass",
  );
  // Later session updates must not change the completion receipt's sequence.
  f.db.mutate(f.s.research_id, "review_session_updated", (m) =>
    f.db.saveReview(m, {
      ...f.db.reviews(f.s.research_id)[0]!,
      session: {
        file_path: "/reviewer/session.jsonl",
        session_id: "review-session",
        leaf_id: "last",
        last_entry_id: "last",
        branch_hash: "branch",
      },
    }),
  );
  expect(f.db.reviewCompletionReceipt(f.s.research_id, "invalid-pass")).toEqual(
    { ...accepted, duplicate: true },
  );
  expect(f.db.reviews(f.s.research_id)).toHaveLength(1);
  expect(f.db.reviews(f.s.research_id)[0]).toMatchObject({
    review_id: "invalid-pass",
    reviewer_id: "reviewer-invalid-pass",
    decision: "approved" as const,
    status: "completed",
    feedback: "Grounded feedback",
  });
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
});

it("does not use review feedback as an experiment admission gate", async () => {
  const f = await serviceFixture();
  await passReview(f);
  patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.validateWorker(f.w.worker_id);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,

      decision: "approved",

      feedback: "Missing detail",
      session: null,
    },
    "review-2",
  );
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "node src/model.js", "run-1"),
  ).resolves.toMatchObject({ result: { status: "starting" } });
});

it("requires approval before running each changed implementation", async () => {
  const f = await serviceFixture();
  const start = (key: string) =>
    f.service.beginEvaluation(f.w.worker_id, "node src/model.js", key);
  await expect(start("unreviewed")).rejects.toThrow("require approval");
  const candidate = await f.service.validateWorker(f.w.worker_id);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,
      decision: "changes_requested",
      feedback:
        "The Markdown says approved, but the structured decision requires fixes.",
      session: null,
    },
    "changes",
  );
  await expect(start("rejected")).rejects.toThrow("require approval");
  await passReview(f, "approved");
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// changed after approval\n",
  );
  await expect(start("dirty")).rejects.toThrow("Keep the worktree clean");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "new version");
  await expect(start("new-commit")).rejects.toThrow("require approval");
  await passReview(f, "new-approval");
  const admitted = await start("approved-version");
  expect(admitted.result.code_commit).toBe(await head(f.w.worktree_path));
});

it("archives every repetition with LFS outputs while retaining implementation approval", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\nmetrics.json filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(f.w.worktree_path, "commit", "-qm", "prepare artifact tracking");
  await passReview(f);
  const approved = await head(f.w.worktree_path);
  const first = await measuredRun(f, "repetition-1", 1);
  const originalMetrics = await readFile(
    join(first.output_directory, "metrics.json"),
    "utf8",
  );
  await writeFile(
    join(first.output_directory, "metrics.json"),
    originalMetrics.replace('"loss":1', '"loss":99'),
  );
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "tampered-measurement",
    ),
  ).rejects.toThrow("metrics.json");
  await writeFile(
    join(first.output_directory, "metrics.json"),
    originalMetrics,
  );
  const second = await measuredRun(f, "repetition-2", 3);
  expect(first.code_commit).toBe(approved);
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(await head(f.w.worktree_path)).toBe(second.output_commit);
  expect(f.db.reviews(f.s.research_id)[0]?.reviewed_commit).toBe(approved);
  await expect(f.service.validateWorker(f.w.worker_id)).resolves.toHaveProperty(
    "commit",
    second.output_commit,
  );
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  const session = deliverySession;
  expect(
    git(
      f.w.worktree_path,
      "show",
      "HEAD:" + experimentRelativePath(f.w) + "/run-1/checkpoint.pt",
    ),
  ).toContain("version https://git-lfs.github.com/spec/v1");
  await f.service.complete(
    f.w.worker_id,
    "# Report",
    session,
    "finished-repetitions",
    "completed",
  );
  expect(
    f.db.worker(f.s.research_id, f.w.worker_id).result?.selected_runs,
  ).toEqual([1, 2]);
  expect(f.db.reviews(f.s.research_id)).toHaveLength(1);
});

it("retains a prior approval when a later review fails without a decision", async () => {
  const f = await serviceFixture();
  await passReview(f, "usable-approval");
  const candidate = await f.service.validateWorker(f.w.worker_id);
  f.service.startReview(
    f.w.worker_id,
    candidate,
    "failed-review",
    "failed-reviewer",
  );
  f.service.finishReviewError(
    "failed-review",
    "Provider unavailable",
    "review",
  );
  // The supervisor returns control to the Worker after reporting review failure.
  patchWorker(f.service, f.w.worker_id, { status: "running" });
  const run = await measuredRun(f, "after-review-error");
  expect(run.code_commit).toBe(candidate.commit);
});

it("reuses original approval after cleanly returning to an archived LFS run", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "*.pt filter=lfs diff=lfs merge=lfs -text\nmetrics.json filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(f.w.worktree_path, "commit", "-qm", "configure LFS");
  await passReview(f, "lfs-original");
  const first = await measuredRun(f, "lfs-first");
  await passReview(f, "lfs-saved");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "lfs-return");
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
});

it("does not inherit approval across an unrecorded empty commit", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "before-empty-commit");
  git(f.w.worktree_path, "commit", "--allow-empty", "-qm", "manual checkpoint");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "unrecorded-empty"),
  ).rejects.toThrow("require approval");
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toHaveLength(1);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "returned-output");
  expect(second.run_number).toBe(2);
});

it("requires review for manually saved run-only output, then inherits that new approval through automatic repetitions", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const approved = await head(f.w.worktree_path);
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "manual-only-output",
    )
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(
    join(run.output_directory, "execution.log"),
    "failed experiment\n",
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "unexpected change\n",
  );
  const result = (
    await f.service.finishEvaluation(
      run.evaluation_id,
      1,
      "Shell failed",
      "manual-only-finish",
    )
  ).result;
  expect(result.output_commit).toBeNull();
  expect(await head(f.w.worktree_path)).toBe(approved);
  git(f.w.worktree_path, "restore", "src/model.js");
  git(f.w.worktree_path, "add", experimentRelativePath(f.w));
  git(f.w.worktree_path, "commit", "-qm", "save failed run outputs only");
  await expect(
    f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "manual-only-unreviewed",
    ),
  ).rejects.toThrow("require approval");
  await passReview(f, "manual-output-approval");
  const second = await measuredRun(f, "after-manual-approval");
  await measuredRun(f, "repeat-after-manual-approval");
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const fourth = await measuredRun(f, "reset-approved-output");
  expect(fourth.run_number).toBe(4);
  expect(git(f.w.worktree_path, "rev-parse", fourth.output_commit! + "^")).toBe(
    second.output_commit,
  );
  const recorded = f.db.evaluation(f.s.research_id, run.evaluation_id);
  expect(recorded.output_commit).toBeNull();
  expect(recorded.status).toBe("failed");
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toHaveLength(2);
});

import { runtimeFixture } from "../support/runtime.js";
import {
  writeRoleRuntime,
  type RoleRuntime,
} from "../../src/supervisor/role-runtime.js";

import { it, expect, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Actor } from "../../src/supervisor/service.js";
import { Supervisor } from "../../src/supervisor/main.js";
import { processIdentity } from "../../src/process/identity.js";
import { git } from "../support/git.js";
import {
  useServiceFixture,
  passReview,
  bindWorker,
  dispatch,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();

it.each([
  "",
  "/.evoresearch/\n!/.evoresearch/\n",
  "/.evoresearch/\n!/.evoresearch/\n/.evoresearch/researches/\n",
])(
  "rejects invalid ignore rules before launching a Reviewer: %j",
  async (rules) => {
    const f = await serviceFixture();
    const actor = await bindWorker(f);
    const runRole = vi.fn();
    const supervisor = new Supervisor(f.db, f.s.research_id, { runRole });
    await writeFile(join(f.w.worktree_path, ".gitignore"), rules);
    // Even a local exclusion cannot substitute for the project's gitignore.
    await writeFile(join(f.repo, ".git/info/exclude"), "/.evoresearch/\n");
    const response = supervisor.operations.submit(
      "invalid-ignore",
      "request_review",
      { actor },
    );
    await expect(response).rejects.toThrow(/must ignore \/\.evoresearch\//);
    expect(runRole).not.toHaveBeenCalled();
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.reviews(f.s.research_id)).toHaveLength(0);
    await writeFile(join(f.w.worktree_path, ".gitignore"), "/.evoresearch/\n");
    git(f.w.worktree_path, "add", ".gitignore");
    git(
      f.w.worktree_path,
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "restore ignore",
    );
    await expect(
      f.service.validateWorker(f.w.worker_id),
    ).resolves.toHaveProperty("commit");
  },
);

it("unblocks implementation and notifies Researcher if the Reviewer fails", async () => {
  const f = await serviceFixture();
  await bindWorker(f);
  const supervisor = new Supervisor(f.db, f.s.research_id);
  f.service.startReview(
    f.w.worker_id,
    { commit: f.w.parent_commit },
    "request",
    "reviewer",
  );
  const token = f.db.issueToken(f.s.research_id, "reviewer", f.w.worker_id),
    actor: Actor = {
      role: "reviewer",
      worker_id: f.w.worker_id,

      token,
      nonce: "review-nonce",
    };
  writeRoleRuntime(f.db, f.s.research_id, "review:request", {
    role: "reviewer",
    worker_id: f.w.worker_id,
    request_id: "request",
    token,
    nonce: actor.nonce!,

    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
  const finish = vi.spyOn(supervisor.operations, "finish");
  await dispatch(supervisor, "failed", "failed", {
    actor,
    error: "Provider unavailable",
    review_request_id: "request",
  });
  expect(f.db.worker(f.s.research_id, f.w.worker_id).last_error).toMatchObject({
    source: "reviewer",
    operation: "run",
    message: "Provider unavailable",
  });
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  expect(finish).toHaveBeenCalledWith(
    "request",
    null,
    "Provider unavailable",
    "review_ended",
  );
  expect(
    f.db
      .messages(f.s.research_id)
      .some(
        (m) =>
          m.kind === "worker_problem" &&
          m.text.includes("Provider unavailable"),
      ),
  ).toBe(true);
});

it("does not start a second Reviewer while this manager owns the first review session", async () => {
  const f = await serviceFixture(),
    actor = await bindWorker(f),
    supervisor = new Supervisor(f.db, f.s.research_id, {
      runRole: async ({ signal }) =>
        new Promise<void>((resolve) => {
          signal!.addEventListener("abort", () => resolve(), { once: true });
        }),
    });
  f.service.startReview(
    f.w.worker_id,
    { commit: f.w.parent_commit },
    "old",
    "reviewer",
  );
  const internal = supervisor as unknown as {
    launch(
      role: "reviewer",
      workerId: string,
      requestId: string,
      candidate: { commit: string },
    ): Promise<void>;
  };
  try {
    await internal.launch(
      "reviewer",
      f.w.worker_id,
      "old",
      await f.service.validateWorker(f.w.worker_id),
    );
    await expect(
      dispatch(supervisor, "new", "request_review", {
        actor,
        worker_id: f.w.worker_id,
      }),
    ).rejects.toThrow("already pending");
  } finally {
    supervisor.stop();
  }
});

it("reuses only an own saved Reviewer and waits for its previous session writer to stop", async () => {
  const f = await serviceFixture();
  await passReview(f, "original-round");
  const original = f.db.reviews(f.s.research_id)[0]!;
  f.db.mutate(f.s.research_id, "saved-reviewer", (m) => {
    f.db.saveReview(m, {
      ...original,
      session: {
        file_path: "/saved/reviewer.jsonl",
        session_id: "saved",
        leaf_id: "leaf",
        last_entry_id: "leaf",
        branch_hash: "a".repeat(64),
      },
    });
  });
  f.db.mutate(f.s.research_id, "foreign-worker", (m) => {
    f.db.saveWorker(m, { ...f.w, worker_id: "another-worker" });
  });
  f.db.mutate(f.s.research_id, "foreign-reviewer", (m) => {
    f.db.saveReview(m, {
      ...original,
      review_id: "foreign-round",
      reviewer_id: "foreign-reviewer",
      worker_id: "another-worker",
    });
  });
  const actor = await bindWorker(f);
  const runRole = vi.fn(async () => {});
  const supervisor = new Supervisor(f.db, f.s.research_id, { runRole });
  const internal = supervisor as unknown as { roles: Map<string, unknown> };
  writeRoleRuntime(f.db, f.s.research_id, "review:original-round", {
    ...runtimeFixture("reviewer"),
    worker_id: f.w.worker_id,
    request_id: "original-round",
    nonce: "disposing",
    token: "old",
    done: true,
  });
  internal.roles.set("disposing", {});
  try {
    for (const reviewer_id of ["missing", "foreign-reviewer", "", 12])
      await expect(
        dispatch(supervisor, "bad-" + String(reviewer_id), "request_review", {
          actor,
          reviewer_id,
        }),
      ).rejects.toThrow("reviewer_id");
    const args = { actor, reviewer_id: original.reviewer_id };
    await dispatch(supervisor, "reuse", "request_review", args);
    expect(
      f.db.reviews(f.s.research_id).some((r) => r.review_id === "reuse"),
    ).toBe(false);
    expect(runRole).not.toHaveBeenCalled();
    internal.roles.delete("disposing");
    // A later launch may fail before publishing any session at all.
    f.service.startReview(
      f.w.worker_id,
      { commit: original.reviewed_commit },
      "startup-error",
      original.reviewer_id,
    );
    f.service.finishReviewError(
      "startup-error",
      "initialization failed",
      "start",
    );
    f.service.workerProblem(
      f.w.worker_id,
      "initialization failed",
      "running",
      "supervisor",
      "start_reviewer",
    );
    await dispatch(supervisor, "reuse", "request_review", args);
    await vi.waitFor(() => expect(runRole).toHaveBeenCalledOnce());
    expect(
      f.db.reviews(f.s.research_id).find((r) => r.review_id === "reuse"),
    ).toMatchObject({
      reviewer_id: original.reviewer_id,
      status: "running",
      decision: null,
      reviewed_commit: original.reviewed_commit,
    });
    expect(
      f.db.db
        .prepare(
          "SELECT agent_id, json_extract(data,'$.review_id') AS review_id FROM agent_runtimes WHERE role='reviewer'",
        )
        .all(),
    ).toEqual([{ agent_id: original.reviewer_id, review_id: "reuse" }]);
    await expect(
      dispatch(supervisor, "original-round", "request_review", { actor }),
    ).resolves.toMatchObject({
      duplicate: true,
      result: { review_id: "original-round" },
    });
    expect(runRole).toHaveBeenCalledOnce();
  } finally {
    internal.roles.delete("disposing");
    supervisor.stop();
  }
});

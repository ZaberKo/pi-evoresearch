import { patchWorker } from "../support/worker-state.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createWorktree, git, head } from "../../src/git.js";
import { reference } from "../../src/pi/context.js";
import { researchTask } from "../../src/task/index.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { researcherContextKey } from "../../src/supervisor/researcher-context.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";
import { workerFixture } from "../support/research.js";

async function fixture(role: "researcher" | "worker") {
  const drain = deferred<void>();
  const roles: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      roles.push(options);
      // Keep the old capability available for final records after stop.
      await drain.promise;
    },
  });
  f.onCleanup(() => drain.resolve());
  await mkdir(f.s.directory, { recursive: true });
  let worker = f.w;
  if (role === "worker") {
    await git(f.root, ["config", "user.name", "Test"]);
    await git(f.root, ["config", "user.email", "test@example.invalid"]);
    await writeFile(join(f.root, ".gitignore"), ".evoresearch/\n");
    await writeFile(join(f.root, "model.txt"), "baseline\n");
    await git(f.root, ["add", ".gitignore", "model.txt"]);
    await git(f.root, ["commit", "--quiet", "-m", "baseline"]);
    const commit = await head(f.root);
    worker = {
      ...workerFixture(f.s, "candidateabc"),
      parent_commit: commit,
    };
    f.store.mutate(f.s.research_id, "baseline_fixture", (m) => {
      m.research.baseline.commit = commit;
      f.store.saveWorker(m, worker);
    });
    await createWorktree(
      researchTask(f.store.getResearch(f.s.research_id)),
      worker,
    );
    await mkdir(worker.experiment_path, { recursive: true });
    await writeFile(worker.assignment.file_path, worker.assignment.content);
    await git(worker.worktree_path, ["add", "evo-" + worker.worker_id]);
    await git(worker.worktree_path, ["commit", "--quiet", "-m", "assignment"]);
    patchWorker(f.supervisor.service, worker.worker_id, { status: "running" });
  }
  await f.internal.launch(
    role,
    role === "worker" ? worker.worker_id : undefined,
  );
  const options = roles.find((options) => options.role === role)!;
  const actor = {
    role,
    token: options.token,
    nonce: options.nonce,
    ...(role === "worker" ? { worker_id: worker.worker_id } : {}),
  };
  const cwd = role === "researcher" ? f.s.directory : worker.worktree_path;
  const manager = SessionManager.create(cwd, join(f.root, "agent", "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Previously accepted role task",
    timestamp: Date.now(),
  });
  const source = reference(manager);
  await f.internal.dispatch("initial-session", "session", {
    actor,
    session: source,
  });
  return { ...f, w: worker, actor, manager, source };
}

it.each(["launch", "refresh"] as const)(
  "rejects %s when stop begins during native session or handoff validation",
  async (method) => {
    const f = await fixture("researcher");
    const before = f.store.snapshot(f.s.research_id);
    // Both operations synchronously enter their real filesystem validation,
    // yielding before the transaction which would accept new work.
    const pending = f.internal.dispatch("late-" + method, method, {
      actor: f.actor,
      ...(method === "launch"
        ? {
            parent_worker_id: null,
            assignment: "# A new proposal",
            description: "Explore a new direction",
            researcher_session_snapshot: f.source,
          }
        : { handoff: "# A new context transition" }),
    });
    f.supervisor.stop(30, "user_stop");
    await expect(pending).rejects.toThrow("shutting down");
    expect(f.store.snapshot(f.s.research_id)).toEqual(before);
    expect(
      f.store.metadata(researcherContextKey(f.s.research_id)),
    ).toBeUndefined();
    expect(
      f.store.replay(
        f.s.research_id,
        method === "launch"
          ? "proposal_accepted"
          : "researcher_refresh_requested",
        "late-" + method,
      ),
    ).toBeUndefined();

    // The admission barrier must not reject this same nonce's existing work.
    f.manager.appendMessage(
      fauxAssistantMessage("Final cancellation evidence"),
    );
    const finalSession = reference(f.manager);
    await expect(
      f.internal.dispatch("final-session", "session", {
        actor: f.actor,
        session: finalSession,
      }),
    ).resolves.toEqual({});
    expect(f.store.getResearch(f.s.research_id).researcher_session).toEqual(
      finalSession,
    );
  },
);

it.each(["request_review", "begin_evaluation"] as const)(
  "rejects %s when stop begins during real candidate validation",
  async (method) => {
    const f = await fixture("worker");
    if (method === "begin_evaluation") {
      const candidate = await f.supervisor.service.validateWorker(
        f.w.worker_id,
      );
      f.supervisor.service.startReview(
        f.w.worker_id,
        candidate,
        "accepted-review",
        "reviewer",
      );
      const reviewer = SessionManager.create(
        f.w.worktree_path,
        join(f.root, "agent", "sessions"),
      );
      reviewer.appendMessage({
        role: "user",
        content: "Review accepted implementation",
        timestamp: Date.now(),
      });
      reviewer.appendMessage(fauxAssistantMessage("Approved implementation"));
      await f.supervisor.service.acceptReview(
        f.w.worker_id,
        {
          reviewed_commit: candidate.commit,
          decision: "approved",
          feedback: "Implementation is approved",
          session: reference(reviewer),
        },
        "accepted-review-result",
        "accepted-review",
      );
    }
    const before = f.store.snapshot(f.s.research_id);
    const pending = f.internal.dispatch("late-" + method, method, {
      actor: f.actor,
      worker_id: f.w.worker_id,
      command: "echo measurement",
    });
    f.supervisor.stop(30, "user_stop");
    await expect(pending).rejects.toThrow("shutting down");
    expect(f.store.snapshot(f.s.research_id)).toEqual(before);
    expect(
      f.store
        .reviews(f.s.research_id)
        .some((review) => review.status === "running"),
    ).toBe(false);
    expect(f.store.evaluations(f.s.research_id)).toEqual([]);
    expect(f.store.worker(f.s.research_id, f.w.worker_id).status).toBe(
      "running",
    );
  },
);

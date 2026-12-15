import {
  writeRoleRuntime,
  type RoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { patchWorker } from "./worker-state.js";
import { Supervisor } from "../../src/supervisor/main.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { git } from "./git.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchTask } from "../../src/task/index.js";
import { afterEach, expect, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";

import { createWorktree } from "../../src/git.js";
import { ResearchService, type Actor } from "../../src/supervisor/service.js";
import { researchFixture } from "./research.js";

/** Own the repositories and databases used by a service contract suite. */
export function useServiceFixture() {
  const roots: string[] = [];
  const stores: Store[] = [];
  async function directory() {
    const root = await mkdtemp(join(tmpdir(), "evo-service-"));
    roots.push(root);
    return root;
  }
  function database(root: string) {
    const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
    stores.push(store);
    return store;
  }
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      for (const store of stores.splice(0)) store.close();
    } finally {
      await Promise.all(
        roots
          .splice(0)
          .map((root) => rm(root, { recursive: true, force: true })),
      );
    }
  });
  const research = researchFixture;

  async function repository() {
    const root = await directory(),
      repo = join(root, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    git(repo, "init", "--quiet");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
    await writeFile(join(repo, "src/protected.ts"), "// protected\n");
    await writeFile(
      join(repo, ".gitignore"),
      "src/ignored.js\n.evoresearch/\n",
    );
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "seed");
    return { root, repo, commit: git(repo, "rev-parse", "HEAD") };
  }
  /** Create a service with one accepted Worker and its committed worktree. */
  async function serviceFixture(maxProposals: number | null = null) {
    const { root, repo, commit } = await repository();
    const db = database(root),
      s = research(repo, "abcdefghijkl", commit);
    s.limits.max_proposals = maxProposals;
    db.createResearch(s);
    await mkdir(s.directory, { recursive: true });
    const assignment = "# Improve\n\n## Proposal\nImplement the proposal";
    const service = new ResearchService(db, s.research_id);
    const actor: Actor = {
      role: "researcher",

      token: db.issueToken(s.research_id, "researcher"),
    };
    const source = null;
    const accepted = await service.launch(
      null,
      assignment,
      "Explore the assigned research direction",
      source,
      "launch-1",
      actor,
    );
    expect(accepted.result).not.toHaveProperty("runner_token");
    expect(JSON.stringify(db.events(s.research_id, 0))).not.toContain(
      "runner_token",
    );
    const w = db.worker(s.research_id, accepted.result.worker_id);
    await createWorktree(researchTask(s), w);
    await mkdir(join(w.worktree_path, experimentRelativePath(w)));
    await writeFile(
      join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
      w.assignment.content,
    );
    git(w.worktree_path, "add", experimentRelativePath(w) + "/assignment.md");
    git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
    service.markWorkerStarted(w.worker_id);
    return { root, repo, db, s, service, actor, w, source, assignment };
  }
  return { directory, database, research, repository, serviceFixture };
}

interface ServiceContext {
  service: ResearchService;
  db: Store;
  s: Research;
  w: Worker;
}

export async function acceptReview(
  f: ServiceContext,
  workerId: string,
  result: Parameters<ResearchService["acceptReview"]>[1],
  requestId: string,
) {
  f.service.startReview(
    workerId,
    { commit: result.reviewed_commit },
    requestId,
    "reviewer-" + requestId,
  );
  return f.service.acceptReview(workerId, result, requestId, requestId);
}

export async function passReview(f: ServiceContext, key = "review-1") {
  patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.validateWorker(f.w.worker_id);
  return acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: candidate.commit,

      decision: "approved",

      feedback: "Faithful",
      session: null,
    },
    key,
  );
}

export async function measuredRun(f: ServiceContext, key: string, loss = 1) {
  const run = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate --output-dir run",
      key,
    )
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(
    join(run.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss },
      auxiliary: { observation: "measured" },
    }),
  );
  await writeFile(join(run.output_directory, "execution.log"), "finished\n");
  await writeFile(
    join(run.output_directory, "checkpoint.pt"),
    "checkpoint payload\n",
  );
  await writeFile(
    join(run.output_directory, "latency-samples.json"),
    "[1,2,3]\n",
  );
  const finished = await f.service.finishEvaluation(
    run.evaluation_id,
    0,
    null,
    key + "-finished",
  );
  expect(finished.result).toMatchObject({ status: "succeeded", error: null });
  return finished.result;
}

export async function bindWorker(f: ServiceContext) {
  const actor: Actor = {
    role: "worker",
    worker_id: f.w.worker_id,

    token: f.db.issueToken(f.s.research_id, "worker", f.w.worker_id),
    nonce: "worker-nonce",
  };
  writeRoleRuntime(f.db, f.s.research_id, f.w.worker_id, {
    role: "worker",
    worker_id: f.w.worker_id,
    nonce: actor.nonce!,
    token: actor.token,

    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
  return actor;
}

export function dispatch(
  supervisor: Supervisor,
  id: string,
  method: string,
  args: unknown,
) {
  return (
    supervisor as unknown as {
      dispatch(id: string, method: string, args: unknown): Promise<unknown>;
    }
  ).dispatch(id, method, args);
}

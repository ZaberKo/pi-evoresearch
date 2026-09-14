import { readMetrics } from "../src/evaluation/metrics.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker } from "../src/protocol/index.js";
import { hash } from "../src/util.js";
import { reference } from "../src/pi/context.js";
const roots: string[] = [];
const stores: Store[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
    max_repairs: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_seq: 0,
    status: "running",
    pause_reason: null,
    accepted_proposals: 0,
    researcher_epoch: 0,
    researcher_session: null,
    researcher_status: "idle",
    address: null,
    instance_id: null,
    owner_pid: null,
    owner_start: null,
    last_error: null,
    limits,
    config: mergeConfig(),
    task: {
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_commit: commit,
      title: "Fixture",
      goal: "Minimize loss",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      scope: {
        allow: ["src/**", "evo-*/**"],
        deny: ["src/protected.ts"],
        description: "Edit only src and own records",
      },
      evaluation: {
        command: "node src/model.js",
        working_directory: ".",
        setup_commands: [],
        description: "fixed",
        pass_environment: [],
        inputs: [],
      },
      limits,
    },
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.task.base_commit,
    status: "queued",
    assignment: "# Proposal",
    assignment_hash: hash("# Proposal"),
    assignment_title: "Proposal",
    worktree: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    record_directory: "evo-" + workerId,
    created_at: Date.now(),
    completed_at: null,

    completed_seq: null,
    final_commit: null,
    candidate_commit: null,
    code_hash: null,
    report_path: null,
    metrics: null,
    session: null,
    source: {
      session: null,
      state_seq: 1,
      assignment_hash: hash("# Proposal"),
      config: s.config.effective,
    },
    repair_count: 0,
    error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import {
  createWorktree,
  validateCandidate,
  safePath,
  head,
} from "../src/git.js";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
async function repository() {
  const root = await directory(),
    repo = join(root, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "--quiet");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "src/model.js"), 'console.log("initial");\n');
  await writeFile(join(repo, "src/protected.ts"), "// protected\n");
  await writeFile(join(repo, ".gitignore"), "src/ignored.js\n.evoresearch/\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "seed");
  return { root, repo, commit: git(repo, "rev-parse", "HEAD") };
}
async function preparedWorker() {
  const { root, repo, commit } = await repository();
  const s = research(repo, "abcdefghijkl", commit),
    w = worker(s);
  await createWorktree(s.task, w);
  await mkdir(join(w.worktree, w.record_directory));
  await writeFile(
    join(w.worktree, w.record_directory, "assignment.md"),
    w.assignment,
  );
  git(w.worktree, "add", w.record_directory + "/assignment.md");
  git(w.worktree, "commit", "--quiet", "-m", "assignment");
  return { root, repo, s, w };
}

import { ResearchService, type Actor } from "../src/supervisor/service.js";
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
    epoch: 0,
    token: db.issueToken(s.research_id, "researcher"),
  };
  const source = {
    session: null,
    state_seq: 1,
    assignment_hash: "",
    config: s.config.effective,
  };
  const accepted = await service.launch(
    null,
    assignment,
    source,
    "launch-1",
    actor,
  );
  const w = db.worker(s.research_id, accepted.result.worker_id);
  await createWorktree(s.task, w);
  await mkdir(join(w.worktree, w.record_directory));
  await writeFile(
    join(w.worktree, w.record_directory, "assignment.md"),
    w.assignment,
  );
  git(w.worktree, "add", w.record_directory + "/assignment.md");
  git(w.worktree, "commit", "--quiet", "-m", "assignment");
  service.updateWorker(w.worker_id, { status: "running" });
  return { root, repo, db, s, service, actor, w, source, assignment };
}
async function passReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key = "review-1",
) {
  f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
  const candidate = await f.service.candidate(f.w.worker_id);
  return f.service.acceptReview(
    f.w.worker_id,
    {
      candidate_commit: candidate.commit,
      code_hash: candidate.code_hash,
      verdict: "pass",
      feedback: "Faithful",
      evidence: [candidate.commit],
      session: null,
    },
    key,
  );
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
  await writeFile(
    join(e.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: ["stable", true] },
    }),
  );
  await f.service.finishEvaluation(e.evaluation_id, 0, null, "finish-1");
  return e;
}

import { Supervisor, type Runtime } from "../src/supervisor/main.js";
import { processIdentity } from "../src/util.js";
async function bindWorker(f: Awaited<ReturnType<typeof serviceFixture>>) {
  const actor: Actor = {
    role: "worker",
    worker_id: f.w.worker_id,
    epoch: 0,
    token: f.w.runner_token,
    nonce: "worker-nonce",
  };
  f.db.setSetting("runtime:" + f.s.research_id + ":" + f.w.worker_id, {
    role: "worker",
    worker_id: f.w.worker_id,
    nonce: actor.nonce!,
    token: actor.token,
    epoch: 0,
    pid: process.pid,
    start: await processIdentity(process.pid),
    launched_at: Date.now(),
  } satisfies Runtime);
  return actor;
}
function dispatch(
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
describe("Supervisor runner recovery and authorization", () => {
  it("rejects an old launch nonce and another Worker target before changing state", async () => {
    const f = await serviceFixture(),
      actor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    await expect(
      dispatch(supervisor, "bad-nonce", "begin_evaluation", {
        actor: { ...actor, nonce: "old" },
        command: "node src/model.js",
      }),
    ).rejects.toThrow("nonce");
    await expect(
      dispatch(supervisor, "other-worker", "begin_evaluation", {
        actor,
        worker_id: "other",
        command: "node src/model.js",
      }),
    ).rejects.toThrow("target");
    expect(f.db.evaluations(f.s.research_id)).toEqual([]);
  });
  it("does not let a random live PID register as an authorized runner", async () => {
    const f = await serviceFixture(),
      actor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    await expect(
      dispatch(supervisor, "register", "register", {
        actor,
        pid: process.pid,
        process_start: await processIdentity(process.pid),
        actual_model: "faux/test",
        actual_thinking: "off",
      }),
    ).rejects.toThrow("not launched");
  });
  it.each([false, true])(
    "settles a failed Worker during pause only when no other Worker remains (other=%s)",
    async (otherActive) => {
      const f = await serviceFixture();
      const actor = await bindWorker(f);
      const supervisor = new Supervisor(f.db, f.s.research_id);
      f.db.mutate(f.s.research_id, "pause_fixture", (m) => {
        m.research.status = "pausing";
        if (otherActive) f.db.saveWorker(m, worker(f.s, "other-worker"));
      });
      await dispatch(supervisor, "failed", "failed", {
        actor,
        error: "Provider unavailable",
      });
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
      expect(f.db.getResearch(f.s.research_id).status).toBe(
        otherActive ? "pausing" : "paused",
      );
      const messages = () =>
        f.db
          .messages(f.s.research_id)
          .filter((m) => m.kind === "worker_problem");
      expect(messages()).toHaveLength(1);
      expect(messages()[0]).toMatchObject({
        worker_id: f.w.worker_id,
        mode: "queue",
      });
      f.service.workerProblem(f.w.worker_id, "Late error", "running");
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
      expect(messages()).toHaveLength(1);
    },
  );
  it("unblocks implementation and notifies Researcher if the Reviewer fails", async () => {
    const f = await serviceFixture();
    await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const token = f.db.issueToken(f.s.research_id, "reviewer", f.w.worker_id),
      actor: Actor = {
        role: "reviewer",
        worker_id: f.w.worker_id,
        epoch: 0,
        token,
        nonce: "review-nonce",
      };
    f.db.setSetting("runtime:" + f.s.research_id + ":review:request", {
      role: "reviewer",
      worker_id: f.w.worker_id,
      request_id: "request",
      token,
      nonce: actor.nonce!,
      epoch: 0,
      pid: process.pid,
      start: await processIdentity(process.pid),
      launched_at: Date.now(),
    } satisfies Runtime);
    f.db.enqueue(
      f.s.research_id,
      "supervisor",
      "request_review",
      { actor },
      "request",
    );
    await dispatch(supervisor, "failed", "failed", {
      actor,
      error: "Provider unavailable",
      review_request_id: "request",
    });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
    expect(f.db.response("request")?.error).toBe("Provider unavailable");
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
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    const internal = supervisor as unknown as {
      launch(
        role: "reviewer",
        workerId: string,
        requestId: string,
        candidate: { commit: string; code_hash: string },
      ): Promise<void>;
    };
    try {
      await internal.launch(
        "reviewer",
        f.w.worker_id,
        "old",
        await f.service.candidate(f.w.worker_id),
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
  it("cancels an accepted execution request before spawn and releases its resources", async () => {
    const f = await serviceFixture(),
      actor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    f.db.mutate(f.s.research_id, "requirements", (m) => {});
    await passReview(f);
    const args = {
      actor,
      worker_id: f.w.worker_id,
      command: "node src/model.js",
    };
    f.db.enqueue(
      f.s.research_id,
      "supervisor",
      "begin_evaluation",
      args,
      "begin",
    );
    const accepted = (await dispatch(
      supervisor,
      "begin",
      "begin_evaluation",
      args,
    )) as { result: { evaluation_id: string } };
    await dispatch(supervisor, "cancel", "cancel_evaluation_request", {
      actor,
      worker_id: f.w.worker_id,
      begin_request_id: "begin",
    });
    expect(
      f.db.evaluation(f.s.research_id, accepted.result.evaluation_id).status,
    ).toBe("failed");
    await expect(
      dispatch(supervisor, "begin", "begin_evaluation", args),
    ).rejects.toThrow("cancelled");
  });
  it("rejects cancellation before acceptance atomically, including a delayed service call", async () => {
    const f = await serviceFixture(),
      actor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    await passReview(f);
    const args = {
      actor,
      worker_id: f.w.worker_id,
      command: "node src/model.js",
    };
    f.db.enqueue(
      f.s.research_id,
      "supervisor",
      "begin_evaluation",
      args,
      "begin",
    );
    await dispatch(supervisor, "cancel", "cancel_evaluation_request", {
      actor,
      begin_request_id: "begin",
    });
    await expect(
      f.service.beginEvaluation(f.w.worker_id, args.command, "begin"),
    ).rejects.toThrow("cancelled");
    expect(f.db.evaluations(f.s.research_id)).toEqual([]);
  });
  it("rebuilds an unclean Researcher session with a new epoch while live Workers remain untouched", async () => {
    const f = await serviceFixture(),
      workerActor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    const source = {
      path: "/native/unfinished.jsonl",
      session_id: "old",
      leaf_id: "unfinished-tool",
      branch_hash: "0".repeat(64),
    };
    f.db.mutate(f.s.research_id, "old_context", (m) => {
      m.research.researcher_session = source;
      m.research.researcher_status = "ready";
      m.research.status = "pausing";
    });
    f.db.setSetting("runtime:" + f.s.research_id + ":researcher", {
      role: "researcher",
      token: f.actor.token,
      nonce: "researcher-old",
      epoch: 0,
      pid: 999999999,
      start: "gone",
      launched_at: Date.now(),
    } satisfies Runtime);
    const internal = supervisor as unknown as {
      alive(runtime: Runtime): Promise<boolean>;
      launch(role: string, workerId?: string): Promise<void>;
      schedule(): Promise<void>;
    };
    internal.alive = async (runtime) => runtime.role === "worker";
    const launches: string[] = [];
    internal.launch = async (role) => {
      launches.push(role);
    };
    const before = f.db.worker(f.s.research_id, f.w.worker_id);
    await internal.schedule();
    const after = f.service.research();
    expect(after.researcher_epoch).toBe(1);
    expect(after.researcher_session).toBeNull();
    expect(after.status).toBe("pausing");
    expect(launches).toEqual(["researcher"]);
    expect(f.db.worker(f.s.research_id, f.w.worker_id)).toEqual(before);
    expect(
      f.db.setting<{ old_session: typeof source }>(
        "researcher_recovery:" + f.s.research_id + ":1",
      )?.old_session,
    ).toEqual(source);
    expect(
      f.db
        .messages(f.s.research_id)
        .some(
          (m) =>
            m.kind === "researcher_recovered" && m.text.includes(source.path),
        ),
    ).toBe(true);
  });
  it("rebuilds a persisted Researcher when its nonce is no longer owned even if the recorded PID is live", async () => {
    const f = await serviceFixture();
    await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    const source = {
      path: "/native/live.jsonl",
      session_id: "live",
      leaf_id: "leaf",
      branch_hash: "0".repeat(64),
    };
    f.db.mutate(f.s.research_id, "context", (m) => {
      m.research.researcher_session = source;
      m.research.researcher_status = "ready";
    });
    f.db.setSetting("runtime:" + f.s.research_id + ":researcher", {
      role: "researcher",
      token: f.actor.token,
      nonce: "researcher-live",
      epoch: 0,
      pid: process.pid,
      start: await processIdentity(process.pid),
      launched_at: Date.now(),
    } satisfies Runtime);
    const internal = supervisor as unknown as {
      launch(role: string): Promise<void>;
      schedule(): Promise<void>;
    };
    const launches: string[] = [];
    internal.launch = async (role) => {
      launches.push(role);
    };
    await internal.schedule();
    expect(launches).toEqual(["researcher"]);
    expect(f.service.research().researcher_epoch).toBe(1);
    expect(f.service.research().researcher_session).toBeNull();
    expect(
      f.db.setting<{ old_session: typeof source }>(
        "researcher_recovery:" + f.s.research_id + ":1",
      )?.old_session,
    ).toEqual(source);
  });
  it("records a verified native session watermark and rejects another worktree header", async () => {
    const f = await serviceFixture(),
      actor = await bindWorker(f),
      supervisor = new Supervisor(f.db, f.s.research_id);
    const sessions = join(f.root, "agent", "sessions");
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, "native.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: "native",
        cwd: f.w.worktree,
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "leaf",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: {
            role: "user",
            content: "Native fixture",
            timestamp: Date.now(),
          },
        }) +
        "\n",
    );
    const ref = reference(SessionManager.open(file, sessions, f.w.worktree));
    await dispatch(supervisor, "session", "session", { actor, session: ref });
    const saved = f.db.watermarkedSession(
      f.s.research_id,
      f.w.worker_id,
      f.service.research().state_seq,
    );
    expect(saved?.path).toBe(file);
    expect(saved?.bytes).toBe((await readFile(file)).length);
    await writeFile(
      file,
      JSON.stringify({ type: "session", id: "native", cwd: f.repo }) + "\n",
    );
    await expect(
      dispatch(supervisor, "bad-session", "session", { actor, session: ref }),
    ).rejects.toThrow("another role or worktree");
  });
});

describe("Completion after implementation review changes", () => {
  async function reportFixture() {
    const f = await serviceFixture();
    await successfulExecution(f);
    const reportPath = f.w.record_directory + "/report.md";
    await writeFile(
      join(f.w.worktree, reportPath),
      "Full experiment completed.",
    );
    git(f.w.worktree, "add", f.w.record_directory);
    await writeFile(
      join(f.w.worktree, f.w.record_directory, "result.json"),
      JSON.stringify({
        primary: { loss: 0 },
        auxiliary: { observation: ["stable", true] },
        selected_runs: [1],
      }),
    );
    git(f.w.worktree, "add", f.w.record_directory);
    git(f.w.worktree, "commit", "--quiet", "-m", "record results");
    const session = {
      path: "/native/worker.jsonl",
      session_id: "native",
      leaf_id: "result",
      branch_hash: "0".repeat(64),
    };
    return { ...f, reportPath, session };
  }
  it("rejects an earlier successful execution after a later review requires repair", async () => {
    const f = await reportFixture();
    const candidate = await f.service.candidate(f.w.worker_id);
    f.service.updateWorker(f.w.worker_id, { status: "reviewing" });
    await f.service.acceptReview(
      f.w.worker_id,
      {
        ...candidate,
        candidate_commit: candidate.commit,
        verdict: "repair_required",
        feedback: "The assignment is not fully implemented",
        evidence: [candidate.commit],
        session: null,
      },
      "review-rejected",
    );
    await expect(
      f.service.complete(f.w.worker_id, f.session, "complete-after-rejection"),
    ).rejects.toThrow("Latest implementation review must pass");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  });
  it("revokes an earlier approval when a fresh Reviewer fails before returning a verdict", async () => {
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
      });
      expect(f.db.worker(f.s.research_id, f.w.worker_id).code_hash).toBeNull();
      expect(f.db.reviews(f.s.research_id, f.w.worker_id).at(-1)?.verdict).toBe(
        "pass",
      );
      await expect(
        f.service.beginEvaluation(
          f.w.worker_id,
          "node src/model.js",
          "run-after-failed-review",
        ),
      ).rejects.toThrow("Request implementation review");
      await expect(
        f.service.complete(
          f.w.worker_id,
          f.session,
          "complete-after-failed-review",
        ),
      ).rejects.toThrow("Latest implementation review must pass");
      expect(
        f.db.worker(f.s.research_id, f.w.worker_id).final_commit,
      ).toBeNull();
    } finally {
      supervisor.stop();
    }
  });
  it("rechecks the review identity when report validation yields to another verdict", async () => {
    const f = await reportFixture();
    const readReviews = f.db.reviews.bind(f.db);
    vi.spyOn(f.db, "reviews").mockImplementationOnce((researchId, workerId) => {
      const reviews = readReviews(researchId, workerId);
      // A new verdict commits after the validation captured its passing review.
      f.db.mutate(f.s.research_id, "concurrent_review", (m) => {
        f.db.saveReview(m, {
          ...reviews.at(-1)!,
          review_id: "later-review",
          verdict: "repair_required",
          feedback: "Implementation flaw discovered",
          created_at: Date.now(),
        });
      });
      return reviews;
    });
    await expect(
      f.service.complete(f.w.worker_id, f.session, "complete-raced"),
    ).rejects.toThrow("Implementation review changed");
    expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  });
});

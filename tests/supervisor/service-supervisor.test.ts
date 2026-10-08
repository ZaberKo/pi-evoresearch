import { patchWorker } from "../support/worker-state.js";
import { resolve } from "node:path";
import { experimentRelativePath } from "../../src/worker-paths.js";
import { researchTask } from "../../src/task/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { researchSpecFixture } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  appendFile,
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { readSessionLog } from "../../src/server/session-log.js";
import { reference } from "../../src/pi/context.js";
import { request } from "../../src/runner/rpc.js";
import { supervisorFixture } from "../support/supervisor.js";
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
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig({ dashboard: { port: 0 } }),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,

    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
}
function database(root: string) {
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  stores.push(store);
  return store;
}

import { execFileSync } from "node:child_process";
import { createWorktree } from "../../src/git.js";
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
import { ResearchService, type Actor } from "../../src/supervisor/service.js";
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
async function passReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  key = "review-1",
) {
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

import { Supervisor, type Runtime } from "../../src/supervisor/main.js";
import { processIdentity } from "../../src/process/identity.js";
async function bindWorker(f: Awaited<ReturnType<typeof serviceFixture>>) {
  const actor: Actor = {
    role: "worker",
    worker_id: f.w.worker_id,

    token: f.db.issueToken(f.s.research_id, "worker", f.w.worker_id),
    nonce: "worker-nonce",
  };
  f.db.setMetadata("runtime:" + f.s.research_id + ":" + f.w.worker_id, {
    role: "worker",
    worker_id: f.w.worker_id,
    nonce: actor.nonce!,
    token: actor.token,

    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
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
      const response = request(
        f.db,
        f.s.research_id,
        "supervisor",
        "request_review",
        { actor },
        "invalid-ignore",
      );
      (
        supervisor as unknown as { operations: { pump(): void } }
      ).operations.pump();
      await expect(response).rejects.toThrow(/must ignore \/\.evoresearch\//);
      expect(runRole).not.toHaveBeenCalled();
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe(
        "running",
      );
      expect(f.db.reviews(f.s.research_id)).toHaveLength(0);
      await writeFile(
        join(f.w.worktree_path, ".gitignore"),
        "/.evoresearch/\n",
      );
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
        process_start_identity: await processIdentity(process.pid),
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
      const recordedError = f.db.worker(
        f.s.research_id,
        f.w.worker_id,
      ).last_error;
      expect(recordedError).toMatchObject({
        source: "worker",
        operation: "run",
        message: "Provider unavailable",
      });
      expect(new Date(recordedError!.occurred_at).toISOString()).toBe(
        recordedError!.occurred_at,
      );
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
      f.service.workerProblem(
        f.w.worker_id,
        "Late error",
        "running",
        "worker",
        "run",
      );
      expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
      expect(messages()).toHaveLength(1);
    },
  );
  it("unblocks implementation and notifies Researcher if the Reviewer fails", async () => {
    const f = await serviceFixture();
    await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
    const token = f.db.issueToken(f.s.research_id, "reviewer", f.w.worker_id),
      actor: Actor = {
        role: "reviewer",
        worker_id: f.w.worker_id,

        token,
        nonce: "review-nonce",
      };
    f.db.setMetadata("runtime:" + f.s.research_id + ":review:request", {
      role: "reviewer",
      worker_id: f.w.worker_id,
      request_id: "request",
      token,
      nonce: actor.nonce!,

      pid: process.pid,
      start_identity: await processIdentity(process.pid),
      launched_at: Date.now(),
      exited_at: null,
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
    expect(
      f.db.worker(f.s.research_id, f.w.worker_id).last_error,
    ).toMatchObject({
      source: "reviewer",
      operation: "run",
      message: "Provider unavailable",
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
    patchWorker(f.service, f.w.worker_id, { status: "reviewing" });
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
  it("cancels an accepted execution request before spawn and releases its resources", async () => {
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
  it("preserves an interrupted Researcher without automatically rebuilding it or counting a refresh", async () => {
    const f = await supervisorFixture({
      runRole: async (options) =>
        new Promise<void>((resolve) => {
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          });
        }),
    });
    patchWorker(f.supervisor.service, f.w.worker_id, { status: "running" });
    await f.internal.launch("worker", f.w.worker_id);
    const source = {
      file_path: "/native/unfinished.jsonl",
      session_id: "old",
      leaf_id: "unfinished-tool",
      last_entry_id: "unfinished-tool",
      branch_hash: "0".repeat(64),
    };
    f.store.mutate(f.s.research_id, "old_context", (m) => {
      m.research.researcher_session = source;
      m.research.researcher_status = "idle";
      m.research.status = "pausing";
    });
    f.store.setMetadata("runtime:" + f.s.research_id + ":researcher", {
      role: "researcher",
      token: f.store.issueToken(f.s.research_id, "researcher"),
      nonce: "researcher-old",

      pid: 999999999,
      start_identity: "gone",
      launched_at: Date.now(),
      exited_at: null,
    } satisfies Runtime);
    const launch = vi.spyOn(f.internal, "launch");
    const before = f.store.worker(f.s.research_id, f.w.worker_id);
    await f.internal.schedule();
    const after = f.supervisor.service.research();
    expect(after.researcher_refresh_count).toBe(0);
    expect(after.researcher_session).toEqual(source);
    expect(after.researcher_status).toBe("failed");
    expect(after.status).toBe("pausing");
    expect(launch).not.toHaveBeenCalled();
    expect(f.store.worker(f.s.research_id, f.w.worker_id)).toEqual(before);
    expect(
      f.store
        .messages(f.s.research_id)
        .some((m) => m.kind === "researcher_recovered"),
    ).toBe(false);
  });
  it("does not restart a missing Researcher even when its recorded PID is still alive", async () => {
    const f = await serviceFixture();
    await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    const source = {
      file_path: "/native/live.jsonl",
      session_id: "live",
      leaf_id: "leaf",
      last_entry_id: "leaf",
      branch_hash: "0".repeat(64),
    };
    f.db.mutate(f.s.research_id, "context", (m) => {
      m.research.researcher_session = source;
      m.research.researcher_status = "idle";
    });
    f.db.setMetadata("runtime:" + f.s.research_id + ":researcher", {
      role: "researcher",
      token: f.actor.token,
      nonce: "researcher-live",

      pid: process.pid,
      start_identity: await processIdentity(process.pid),
      launched_at: Date.now(),
      exited_at: null,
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
    expect(launches).toEqual([]);
    expect(f.service.research().researcher_refresh_count).toBe(0);
    expect(f.service.research().researcher_session).toEqual(source);
    expect(f.service.research().researcher_status).toBe("failed");
  });
  it("records verified native entry identities and rejects another worktree header", async () => {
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
        cwd: f.w.worktree_path,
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
    const ref = reference(
      SessionManager.open(file, sessions, f.w.worktree_path),
    );
    await dispatch(supervisor, "session", "session", { actor, session: ref });
    expect(f.db.worker(f.s.research_id, f.w.worker_id).session).toEqual(ref);
    expect(ref.last_entry_id).toBe("leaf");
    // A concurrent writer has only emitted part of its next JSONL record.
    const original = await readFile(file);
    const next =
      JSON.stringify({
        type: "message",
        id: "next",
        parentId: "leaf",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "下一条消息", timestamp: Date.now() },
      }) + "\n";
    const partial = next.slice(0, 30);
    await appendFile(file, partial);
    await dispatch(supervisor, "partial-session", "session", {
      actor,
      session: ref,
    });
    const seq = f.service.research().state_version;
    expect(await readFile(file, "utf8")).toBe(
      original.toString("utf8") + partial,
    );
    expect(
      f.db
        .snapshot(f.s.research_id, seq)
        .workers.find((w) => w.worker_id === f.w.worker_id)?.session,
    ).toEqual(ref);
    const history = () =>
      readSessionLog(f.db, f.s.research_id, {
        target: f.w.worker_id,
        seq,
        view: "history",
        before: null,
      });
    expect((await history()).entries).toEqual([
      expect.objectContaining({ id: "leaf" }),
    ]);
    await appendFile(file, next.slice(partial.length));
    expect((await history()).entries).toEqual([
      expect.objectContaining({ id: "leaf" }),
    ]);
    await appendFile(file, "{broken}\n");
    await expect(
      dispatch(supervisor, "earlier-intact-session", "session", {
        actor,
        session: ref,
      }),
    ).resolves.toBeDefined();

    await writeFile(
      file,
      original
        .toString("utf8")
        .split("\n")
        .map((line, index) =>
          index === 0
            ? JSON.stringify({ ...JSON.parse(line), cwd: f.repo })
            : line,
        )
        .join("\n"),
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
});

describe("formal execution admission queue", () => {
  async function queueFixture() {
    const f = await serviceFixture();
    await passReview(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    const first = { worker: f.w, actor: await bindWorker(f) };
    const accepted = await f.service.launch(
      null,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "queue-worker",
      f.actor,
    );
    const w = f.db.worker(f.s.research_id, accepted.result.worker_id);
    await createWorktree(researchTask(f.s), w);
    await mkdir(join(w.worktree_path, experimentRelativePath(w)));
    await writeFile(
      join(w.worktree_path, experimentRelativePath(w), "assignment.md"),
      w.assignment.content,
    );
    git(w.worktree_path, "add", ".");
    git(w.worktree_path, "commit", "--quiet", "-m", "assignment");
    patchWorker(f.service, w.worker_id, { status: "running" });
    const secondFixture = { ...f, w };
    await passReview(secondFixture, "queue-review");
    const second = { worker: w, actor: await bindWorker(secondFixture) };
    f.db.mutate(f.s.research_id, "queue-limit", (m) => {
      m.research.limits.max_parallel_evaluations = 1;
    });
    const pump = () =>
      (
        supervisor as unknown as { operations: { pump(): void } }
      ).operations.pump();
    const enqueue = (who: typeof first, requestId: string) =>
      f.db.enqueue(
        f.s.research_id,
        "supervisor",
        "begin_evaluation",
        {
          actor: who.actor,
          worker_id: who.worker.worker_id,
          command: "node src/model.js",
        },
        requestId,
      );
    const until = async (check: () => void) =>
      vi.waitFor(() => {
        pump();
        check();
      });
    const idle = async () =>
      vi.waitFor(() =>
        expect(
          (supervisor as unknown as { operations: { size: number } }).operations
            .size,
        ).toBe(0),
      );
    return { ...f, supervisor, first, second, pump, enqueue, until, idle };
  }

  it("inherits Worker capacity for queued experiments and honors an explicit evaluation limit", async () => {
    const f = await queueFixture();
    f.db.mutate(f.s.research_id, "inherit-evaluation-limit", (m) => {
      m.research.limits.max_concurrent_workers = 1;
      m.research.limits.max_parallel_evaluations = null;
    });
    await f.service.beginEvaluation(
      f.first.worker.worker_id,
      "node src/model.js",
      "inherit-first",
    );
    expect(f.service.hasEvaluationCapacity()).toBe(false);
    f.enqueue(f.second, "inherit-second");
    f.pump();
    await f.idle();
    expect(f.db.response("inherit-second")?.finished_at).toBeNull();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);

    f.db.mutate(f.s.research_id, "explicit-evaluation-limit", (m) => {
      m.research.limits.max_parallel_evaluations = 2;
    });
    expect(f.service.hasEvaluationCapacity()).toBe(true);
    await f.until(() =>
      expect(f.db.response("inherit-second")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
  });

  it("admits FIFO even for equal timestamps, keeps waiting in one request, and releases after failure", async () => {
    const f = await queueFixture();
    f.enqueue(f.first, "z-first");
    f.enqueue(f.second, "a-second");
    f.db.db.prepare("UPDATE rpc_calls SET created_at=1").run();
    expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([
      f.first.worker.worker_id,
      f.second.worker.worker_id,
    ]);
    expect(
      f.db.snapshot(f.s.research_id, f.service.research().state_version)
        .evaluation_queue,
    ).toBeUndefined();
    await f.until(() =>
      expect(f.db.response("z-first")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    const first = f.db.evaluations(f.s.research_id)[0]!;
    expect(first.worker_id).toBe(f.first.worker.worker_id);
    for (let i = 0; i < 3; i++) {
      f.pump();
      await f.idle();
    }
    expect(f.db.response("a-second")?.finished_at).toBeNull();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
    expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([
      f.second.worker.worker_id,
    ]);
    await f.supervisor.service.finishEvaluation(
      first.evaluation_id,
      null,
      "failed before start",
      "finish-first",
      { never_started: true },
    );
    // Pausing dispatch must not pause already accepted Workers' experiments.
    f.db.mutate(f.s.research_id, "pause", (m) => {
      m.research.status = "pausing";
    });
    await f.until(() =>
      expect(f.db.response("a-second")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    expect(
      f.db
        .evaluations(f.s.research_id)
        .filter((e) => e.status === "starting")
        .map((e) => e.worker_id),
    ).toEqual([f.second.worker.worker_id]);
  });

  it("processes cancellation while capacity is full, including unresolved processes", async () => {
    const f = await queueFixture();
    const e = (
      await f.service.beginEvaluation(
        f.first.worker.worker_id,
        "node src/model.js",
        "occupied",
      )
    ).result;
    f.db.mutate(f.s.research_id, "unknown", (m) =>
      f.db.saveEvaluation(m, { ...e, status: "unknown" }),
    );
    f.enqueue(f.second, "waiting");
    f.pump();
    await f.idle();
    expect(f.db.response("waiting")?.finished_at).toBeNull();
    f.db.enqueue(
      f.s.research_id,
      "supervisor",
      "cancel_evaluation_request",
      {
        actor: f.second.actor,
        worker_id: f.second.worker.worker_id,
        begin_request_id: "waiting",
      },
      "cancel-waiting",
    );
    await f.until(() =>
      expect(f.db.response("waiting")?.error_code).toBe("request_cancelled"),
    );
    await f.idle();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
    expect(f.db.snapshot(f.s.research_id).evaluation_queue).toEqual([]);
  });

  it("admits queued experiments only after a terminal Worker's descendant cleanup is confirmed", async () => {
    const f = await queueFixture();
    const execution = (
      await f.service.beginEvaluation(
        f.first.worker.worker_id,
        "node src/model.js",
        "interrupted-first",
      )
    ).result;
    patchWorker(f.service, f.first.worker.worker_id, { status: "interrupted" });
    f.db.mutate(f.s.research_id, "unknown_outcome", (m) =>
      f.db.saveEvaluation(m, { ...execution, status: "unknown" }),
    );
    const key = "runtime:" + f.s.research_id + ":" + f.first.worker.worker_id;
    const runtime = f.db.metadata<Runtime>(key)!;
    for (const status of ["pending", "unconfirmed"] as const) {
      f.db.setMetadata(key, { ...runtime, cleanup: { status } });
      expect(f.service.hasEvaluationCapacity()).toBe(false);
      await expect(
        f.service.beginEvaluation(
          f.second.worker.worker_id,
          "node src/model.js",
          "blocked-" + status,
        ),
      ).rejects.toMatchObject({ code: "capacity_full" });
    }
    f.enqueue(f.second, "after-cleanup");
    f.pump();
    await f.idle();
    expect(f.db.response("after-cleanup")?.finished_at).toBeNull();
    f.db.setMetadata(key, { ...runtime, cleanup: { status: "confirmed" } });
    expect(f.service.hasEvaluationCapacity()).toBe(true);
    await f.until(() =>
      expect(f.db.response("after-cleanup")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    expect(f.db.response("after-cleanup")?.error).toBeNull();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
    expect(
      f.db.evaluation(f.s.research_id, execution.evaluation_id).status,
    ).toBe("unknown");
  });

  it("rejects uncommitted code on admission without blocking the next request", async () => {
    const f = await queueFixture();
    const e = (
      await f.service.beginEvaluation(
        f.first.worker.worker_id,
        "node src/model.js",
        "occupied",
      )
    ).result;
    f.enqueue(f.second, "bad-head");
    f.enqueue(f.first, "next");
    f.pump();
    await f.idle();
    await writeFile(
      join(f.second.worker.worktree_path, "src/model.js"),
      'console.log("changed");\n',
    );
    await f.supervisor.service.finishEvaluation(
      e.evaluation_id,
      null,
      "cancel",
      "release",
      { never_started: true },
    );
    await f.until(() =>
      expect(f.db.response("bad-head")?.error).toMatch(/commit|clean/i),
    );
    await f.until(() =>
      expect(f.db.response("next")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    expect(
      f.db
        .evaluations(f.s.research_id)
        .filter((run) => run.worker_id === f.second.worker.worker_id),
    ).toEqual([]);
  });

  it("keeps waiting if the concurrency limit is lowered during validation", async () => {
    const f = await queueFixture();
    await f.service.beginEvaluation(
      f.first.worker.worker_id,
      "node src/model.js",
      "occupied",
    );
    f.db.mutate(f.s.research_id, "raise-limit", (m) => {
      m.research.limits.max_parallel_evaluations = 2;
    });
    const candidate = f.supervisor.service.validateWorker.bind(
      f.supervisor.service,
    );
    vi.spyOn(f.supervisor.service, "validateWorker").mockImplementationOnce(
      async (...args) => {
        const value = await candidate(...args);
        f.db.mutate(f.s.research_id, "lower-limit", (m) => {
          m.research.limits.max_parallel_evaluations = 1;
        });
        return value;
      },
    );
    f.enqueue(f.second, "waiting");
    f.pump();
    await f.idle();
    expect(f.db.response("waiting")).toMatchObject({
      finished_at: null,
      error: null,
    });
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(1);
    f.db.mutate(f.s.research_id, "raise-again", (m) => {
      m.research.limits.max_parallel_evaluations = 2;
    });
    await f.until(() =>
      expect(f.db.response("waiting")?.finished_at).not.toBeNull(),
    );
    await f.idle();
    expect(f.db.evaluations(f.s.research_id)).toHaveLength(2);
  });

  it("does not admit a request when shutdown races candidate validation", async () => {
    const f = await queueFixture();
    const original = f.supervisor.service.validateWorker.bind(
      f.supervisor.service,
    );
    vi.spyOn(f.supervisor.service, "validateWorker").mockImplementation(
      async (...args) => {
        const candidate = await original(...args);
        f.supervisor.stop();
        return candidate;
      },
    );
    f.enqueue(f.first, "stopping");
    await f.until(() =>
      expect(f.db.response("stopping")?.error).toContain("shutting down"),
    );
    await f.idle();
    expect(f.db.evaluations(f.s.research_id)).toEqual([]);
  });
});

async function acceptReview(
  f: Awaited<ReturnType<typeof serviceFixture>>,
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
  f.db.setMetadata("runtime:" + f.s.research_id + ":review:original-round", {
    role: "reviewer",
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
  } finally {
    internal.roles.delete("disposing");
    supervisor.stop();
  }
});

it.each(["commit-tree", "update-ref", "reset"])(
  "terminates the Worker when automatic run saving fails at %s",
  async (step) => {
    const f = await serviceFixture();
    await passReview(f);
    const actor = await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    const controller = new AbortController();
    (supervisor as unknown as { roles: Map<string, unknown> }).roles.set(
      actor.nonce!,
      { controller },
    );
    const run = (
      await supervisor.service.beginEvaluation(
        f.w.worker_id,
        "evaluate",
        "admit",
      )
    ).result;
    supervisor.service.evaluationProcess(
      run.evaluation_id,
      999999999,
      "test-exited-process",
    );
    await mkdir(run.output_directory);
    await writeFile(run.log_path, "measured output\n");
    await writeFile(
      join(run.output_directory, "metrics.json"),
      JSON.stringify({
        primary: { loss: 1 },
        auxiliary: { observation: "ok" },
      }),
    );
    const commands = await import("../../src/resources/commands.js");
    const execute = commands.executeCommand;
    const spy = vi
      .spyOn(commands, "executeCommand")
      .mockImplementation((...args) => {
        if (args[0] === "git" && args[1]?.includes(step))
          return Promise.reject(new Error("Disk write failed"));
        return execute(...args);
      });
    try {
      await expect(
        dispatch(supervisor, "finish", "finish_evaluation", {
          actor,
          evaluation_id: run.evaluation_id,
          exit_code: 0,
          error: null,
        }),
      ).rejects.toThrow("Disk write failed");
    } finally {
      spy.mockRestore();
    }
    expect(controller.signal.aborted).toBe(true);
    expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("failed");
    expect(f.db.evaluation(f.s.research_id, run.evaluation_id)).toMatchObject({
      status: "failed",
      output_commit: null,
      archive_error: "Disk write failed",
    });
    expect(
      f.db
        .messages(f.s.research_id)
        .some((message) => message.kind === "worker_problem"),
    ).toBe(true);
    await expect(
      dispatch(supervisor, "again", "begin_evaluation", {
        actor,
        worker_id: f.w.worker_id,
        command: "evaluate",
      }),
    ).rejects.toThrow();
  },
);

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

it("fails the Researcher when its handoff cannot be saved", async () => {
  const f = await serviceFixture();
  const actor: Actor = {
    role: "researcher",
    token: f.db.issueToken(f.s.research_id, "researcher"),
    nonce: "researcher-storage",
  };
  f.db.setMetadata("runtime:" + f.s.research_id + ":researcher", {
    role: "researcher",
    token: actor.token,
    nonce: actor.nonce!,
    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
  } satisfies Runtime);
  const supervisor = new Supervisor(f.db, f.s.research_id);
  const controller = new AbortController();
  (supervisor as unknown as { roles: Map<string, unknown> }).roles.set(
    actor.nonce!,
    { controller },
  );
  const util = await import("../../src/util.js");
  const spy = vi
    .spyOn(util, "atomicWrite")
    .mockRejectedValue(new Error("Handoff disk error"));
  try {
    await expect(
      dispatch(supervisor, "refresh-failure", "refresh", {
        actor,
        handoff: "Continue here",
      }),
    ).rejects.toThrow("Handoff disk error");
  } finally {
    spy.mockRestore();
  }
  expect(controller.signal.aborted).toBe(true);
  expect(f.db.getResearch(f.s.research_id).researcher_status).toBe("failed");
  expect(f.db.getResearch(f.s.research_id).researcher_refresh_count).toBe(0);
});

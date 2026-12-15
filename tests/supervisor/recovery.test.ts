import {
  writeRoleRuntime,
  readRoleRuntime,
  type RoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { patchWorker } from "../support/worker-state.js";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import { reference } from "../../src/pi/context.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Research, SessionRef, Worker } from "../../src/protocol/index.js";
import {
  databaseGuardReport,
  writeGuardReport,
} from "../../src/resources/guard-report.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { request } from "../../src/runner/rpc.js";
import { Store } from "../../src/store/index.js";
import {
  Supervisor,
  type SupervisorOptions,
} from "../../src/supervisor/main.js";
import { reconcileRoleCleanup } from "../../src/supervisor/processes.js";
import { type Actor } from "../../src/supervisor/service.js";
import { researchTask } from "../../src/task/index.js";
import { experimentRelativePath, workerPaths } from "../../src/worker-paths.js";
import { baselineFixture } from "../support/baseline.js";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const clean of cleanup.splice(0)) await clean();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function fixture(prepareGit = false, options: SupervisorOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "evo-audit-recovery-"));
  const store = new Store(join(root, "agent", "evoresearch", "state.sqlite"));
  cleanup.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const limits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const config = mergeConfig({ dashboard: { port: 0 } });
  const directory = join(root, ".evoresearch", "abcdefghijkl");
  const paths = workerPaths(directory, "mnopqrstuvwx");
  await mkdir(paths.worktree_path, { recursive: true });
  let baseCommit = "a".repeat(40);
  if (prepareGit) {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", paths.worktree_path, ...args], {
        encoding: "utf8",
      }).trim();
    git("init", "--quiet", "-b", paths.branch);
    git("config", "user.name", "Audit");
    git("config", "user.email", "audit@example.invalid");
    await writeFile(join(paths.worktree_path, "model.txt"), "evaluated code");
    git("add", ".");
    git("commit", "--quiet", "-m", "seed");
    baseCommit = git("rev-parse", "HEAD");
  }
  const research: Research = {
    baseline: baselineFixture(root, baseCommit),
    research_id: "abcdefghijkl",
    directory,
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 1,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "failed",
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
    limits,
    config,
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, []),
      path: join(root, "research.md"),
      raw: "task",
      hash: "task",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + baseCommit.slice(0, 7),
      title: "Task",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [],
      limits,
    }),
  };
  store.createResearch(research);
  const worker: Worker = {
    worker_id: "mnopqrstuvwx",
    research_id: research.research_id,
    parent_worker_id: null,
    parent_commit: research.baseline.commit,
    status: "running",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: paths.assignment,
      content: "Proposal",
    },
    worktree_path: paths.worktree_path,
    branch: paths.branch,
    experiment_path: paths.experiment_path,
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
  store.mutate(research.research_id, "fixture", (m) => {
    store.saveWorker(m, worker);
    store.saveReview(m, {
      status: "completed",
      finished_at: Date.now(),
      last_error: null,
      review_id: "review",

      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: research.research_id,
      worker_id: worker.worker_id,
      reviewed_commit: "b".repeat(40),

      feedback: "Correct",
      session: null,
      created_at: Date.now(),
    });
  });
  const actor: Actor = {
    role: "worker",
    worker_id: worker.worker_id,
    token: store.issueToken(research.research_id, "worker", worker.worker_id),

    nonce: "nonce",
  };
  const runtimeKey = [research.research_id, worker.worker_id] as const;
  writeRoleRuntime(store, ...runtimeKey, {
    role: "worker",
    worker_id: worker.worker_id,
    token: actor.token,
    nonce: actor.nonce!,

    pid: process.pid,
    start_identity: "test",
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
  const supervisor = new Supervisor(store, research.research_id, options);
  const internal = supervisor as unknown as {
    dispatch(id: string, method: string, args: unknown): Promise<unknown>;
    schedule(): Promise<void>;
    hasRoleTask(runtime: RoleRuntime): boolean;
    launch(role: string, workerId?: string, requestId?: string): Promise<void>;
    validateSession(actor: Actor, session: SessionRef): Promise<void>;
  };
  return {
    root,
    store,
    research,
    worker,
    actor,
    runtimeKey,
    supervisor,
    internal,
  };
}

it("does not let a delayed review request replace an execution already admitted", async () => {
  const f = await fixture(true),
    pending = deferred<{ commit: string }>(),
    entered = deferred<void>();
  f.store.mutate(f.research.research_id, "approved-head", (m) => {
    const review = f.store.reviews(
      f.research.research_id,
      f.worker.worker_id,
    )[0]!;
    f.store.saveReview(m, {
      ...review,
      reviewed_commit: f.worker.parent_commit,
    });
  });
  let first = true;
  vi.spyOn(f.supervisor.service, "validateWorker").mockImplementation(
    async () => {
      if (first) {
        first = false;
        entered.resolve();
        return pending.promise;
      }
      return { commit: f.worker.parent_commit };
    },
  );
  f.internal.launch = vi.fn(async () => {});
  const review = f.internal.dispatch("late-review", "request_review", {
    actor: f.actor,
  });
  await entered.promise;
  const execution = await f.supervisor.service.beginEvaluation(
    f.worker.worker_id,
    "true",
    "execution",
  );
  const rejected = expect(review).rejects.toThrow("status is evaluating");
  pending.resolve({ commit: f.worker.parent_commit });
  await rejected;
  expect(
    f.store.worker(f.research.research_id, f.worker.worker_id).status,
  ).toBe("evaluating");
  expect(
    f.store.evaluation(f.research.research_id, execution.result.evaluation_id)
      .status,
  ).toBe("starting");
  expect(f.internal.launch).not.toHaveBeenCalled();
});

it("does not reopen a finished runner while a native session file is being validated", async () => {
  const f = await fixture(),
    pending = deferred<void>(),
    entered = deferred<void>();
  const session = {
    file_path: "native.jsonl",
    session_id: "session",
    leaf_id: "leaf",
    last_entry_id: "leaf",
    branch_hash: "0".repeat(64),
  };
  f.internal.validateSession = async () => {
    entered.resolve();
    return pending.promise;
  };
  const saving = f.internal.dispatch("session", "session", {
    actor: f.actor,
    session,
  });
  await entered.promise;
  writeRoleRuntime(f.store, ...f.runtimeKey, {
    ...readRoleRuntime(f.store, ...f.runtimeKey)!,
    done: true,
    error: "finished",
  });
  pending.resolve();
  await saving;
  expect(readRoleRuntime(f.store, ...f.runtimeKey)).toMatchObject({
    done: true,
    error: "finished",
    session,
  });
});

it("preserves confirmed cleanup when a Worker finishes while its final session is being validated", async () => {
  const f = await fixture();
  const session = {
    file_path: "native.jsonl",
    session_id: "session",
    leaf_id: "leaf",
    last_entry_id: "leaf",
    branch_hash: "0".repeat(64),
  };
  patchWorker(f.supervisor.service, f.worker.worker_id, {
    status: "running",
    session,
    final_commit: "b".repeat(40),
    report: {
      file_path: join(f.worker.experiment_path, "report.md"),
      content: "",
    },
    result: { primary: { loss: 1 }, auxiliary: {}, selected_runs: [1] },
  });
  const guardPid = 2147483647;
  const runtime = readRoleRuntime(f.store, ...f.runtimeKey)!;
  writeRoleRuntime(f.store, ...f.runtimeKey, {
    ...runtime,
    pid: null,
    cleanup: { status: "pending" },
  });
  const entered = deferred<void>();
  const finishValidation = deferred<void>();
  f.internal.validateSession = async () => {
    entered.resolve();
    await finishValidation.promise;
  };
  const closing = f.internal.dispatch("close-after-guard", "close_worker", {
    actor: f.actor,
    session,
  });
  await entered.promise;
  writeRoleRuntime(f.store, ...f.runtimeKey, {
    ...readRoleRuntime(f.store, ...f.runtimeKey)!,
    guard_pid: guardPid,
    guard_start_identity: "registered-guard",
  });
  const target = databaseGuardReport(
    f.store.path,
    "worker",
    f.worker.worker_id,
    runtime.nonce,
  );
  writeGuardReport(target, { pid: guardPid, confirmed: true, errors: [] });
  try {
    await reconcileRoleCleanup(f.store, f.research.research_id);
    await expect(readFile(target.path, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    finishValidation.resolve();
    await closing;
  }
  await reconcileRoleCleanup(f.store, f.research.research_id);
  expect(readRoleRuntime(f.store, ...f.runtimeKey)).toMatchObject({
    done: true,
    guard_pid: guardPid,
    guard_start_identity: "registered-guard",
    cleanup: { status: "confirmed" },
  });
  expect(f.supervisor.service.reservedWorkerIds().has(f.worker.worker_id)).toBe(
    false,
  );
});

it("requires a forward, fully closed native tool interaction before completing a Worker", async () => {
  const f = await fixture();
  const manager = SessionManager.create(
    f.worker.worktree_path,
    join(f.root, "agent", "sessions"),
  );
  manager.appendMessage({
    role: "user",
    content: "Finish",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Preparing result"));
  const before = reference(manager);
  const call = fauxToolCall("complete_worker", {
    report: "Measured result on the reviewed code.",
  });
  manager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  const pending = reference(manager);
  patchWorker(f.supervisor.service, f.worker.worker_id, {
    status: "running",
    session: pending,
    final_commit: "b".repeat(40),
    report: {
      file_path: join(f.worker.experiment_path, "report.md"),
      content: "",
    },
    result: { primary: { loss: 1 }, auxiliary: {}, selected_runs: [1] },
  });
  await expect(
    f.internal.dispatch("bad-leaf", "session", {
      actor: f.actor,
      session: { ...pending, leaf_id: "missing" },
    }),
  ).rejects.toThrow("leaf is missing");
  await expect(
    f.internal.dispatch("pending", "close_worker", {
      actor: f.actor,
      session: pending,
    }),
  ).rejects.toThrow("unfinished tool interaction");
  await expect(
    f.internal.dispatch("backwards", "close_worker", {
      actor: f.actor,
      session: before,
    }),
  ).rejects.toThrow("descend");
  expect(
    f.store.worker(f.research.research_id, f.worker.worker_id).status,
  ).toBe("running");
  manager.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: "complete_worker",
    content: [
      {
        type: "text",
        text: JSON.stringify({ report_path: "evo-mnopqrstuvwx/report.md" }),
      },
    ],
    isError: false,
    timestamp: Date.now(),
  });
  await f.internal.dispatch("closed", "close_worker", {
    actor: f.actor,
    session: reference(manager),
  });
  expect(
    f.store.worker(f.research.research_id, f.worker.worker_id).status,
  ).toBe("completed");
  expect(
    f.store.messages(f.research.research_id).filter((m) => m.kind === "result"),
  ).toHaveLength(1);
});

it("freezes the first submitted report while its native tool result is still closing", async () => {
  const f = await fixture();
  patchWorker(f.supervisor.service, f.worker.worker_id, {
    status: "running",
    final_commit: "b".repeat(40),
    report: {
      file_path: join(f.worker.experiment_path, "report.md"),
      content: "",
    },
  });
  await expect(
    f.supervisor.service.complete(
      f.worker.worker_id,
      "Replacement report",
      {
        file_path: "session",
        session_id: "session",
        leaf_id: "leaf",
        last_entry_id: "leaf",
        branch_hash: "0".repeat(64),
      },
      "replacement",
      "completed",
    ),
  ).rejects.toThrow("already submitted its report");
  expect(
    f.store.worker(f.research.research_id, f.worker.worker_id).report
      ?.file_path,
  ).toBe(join(f.worker.experiment_path, "report.md"));
});

it("does not persist an operation when its caller was cancelled before submission", async () => {
  const f = await fixture(),
    signal = AbortSignal.abort();
  await expect(
    request(
      f.supervisor.operations.submit.bind(f.supervisor.operations),
      "launch",
      {},
      "cancelled",
      signal,
    ),
  ).rejects.toThrow("before submission");
  expect(f.supervisor.operations.pendingCount).toBe(0);
});

it("rejects a report commit whose code changed after the evaluated candidate was checked", async () => {
  const f = await fixture(true);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", f.worker.worktree_path, ...args], {
      encoding: "utf8",
    }).trim();
  await writeFile(
    join(f.worker.worktree_path, ".gitignore"),
    "/.evoresearch/\n",
  );
  await mkdir(
    join(f.worker.worktree_path, experimentRelativePath(f.worker), "run-1"),
    {
      recursive: true,
    },
  );
  await writeFile(
    join(
      f.worker.worktree_path,
      experimentRelativePath(f.worker),
      "assignment.md",
    ),
    f.worker.assignment.content,
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "measured implementation");
  const codeCommit = git("rev-parse", "HEAD");
  const metrics = { primary: { loss: 1 }, auxiliary: {} };
  const output = join(
    f.worker.worktree_path,
    experimentRelativePath(f.worker),
    "run-1",
  );
  await writeFile(join(output, "metrics.json"), JSON.stringify(metrics));
  await writeFile(join(output, "execution.log"), "measured run\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "measured result");
  f.store.mutate(f.research.research_id, "prepared", (m) => {
    m.research.baseline.directory = join(
      f.worker.worktree_path,
      researchTask(m.research).base_branch,
    );
    f.store.saveWorker(m, {
      ...f.store.worker(f.research.research_id, f.worker.worker_id),
      status: "running",
    });
  });
  const candidate = await f.supervisor.service.validateWorker(
    f.worker.worker_id,
  );
  f.store.mutate(f.research.research_id, "measured", (m) => {
    f.store.saveReview(m, {
      ...f.store.reviews(f.research.research_id, f.worker.worker_id).at(-1)!,
      reviewed_commit: codeCommit,
    });
    f.store.saveEvaluation(m, {
      evaluation_id: "measured",
      research_id: f.research.research_id,
      worker_id: f.worker.worker_id,
      run_number: 1,
      output_directory: output,
      code_commit: codeCommit,
      output_commit: candidate.commit,
      archive_error: null,

      command: "true",
      status: "succeeded",
      created_at: Date.now(),
      finished_at: Date.now(),
      pid: null,
      process_start_identity: null,
      exit_code: 0,
      metrics,
      log_path: join(output, "execution.log"),

      error: null,
    });
  });
  let edits = 0;
  vi.spyOn(f.supervisor.service, "validateWorker").mockImplementation(
    async () => {
      // A helper/user commit lands in the async interval between candidate and report reads.
      await writeFile(
        join(f.worker.worktree_path, "model.txt"),
        "different unmeasured code " + ++edits,
      );
      git("add", "model.txt");
      git("commit", "--quiet", "-m", "concurrent code change");
      return candidate;
    },
  );
  await expect(
    f.supervisor.service.complete(
      f.worker.worker_id,
      "Success on evaluated code",
      {
        file_path: "native",
        session_id: "session",
        leaf_id: "leaf",
        last_entry_id: "leaf",
        branch_hash: "0".repeat(64),
      },
      "concurrent-result",
      "completed",
    ),
  ).rejects.toThrow("HEAD changed");
  expect(
    f.store.worker(f.research.research_id, f.worker.worker_id).final_commit,
  ).toBeNull();
});

it("launches fresh and restarted role sessions in the host without changing its cwd", async () => {
  const launches: RunnerOptions[] = [];
  const f = await fixture(false, {
    runRole: async (options) => {
      launches.push(options);
    },
  });
  const cwd = process.cwd();
  vi.mocked(spawn).mockClear();
  await f.internal.launch("worker", f.worker.worker_id);
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  const first = readRoleRuntime(f.store, ...f.runtimeKey)!;
  await vi.waitFor(() => expect(f.internal.hasRoleTask(first)).toBe(false));
  await f.internal.launch("worker", f.worker.worker_id);
  await vi.waitFor(() => expect(launches).toHaveLength(2));
  expect(spawn).not.toHaveBeenCalled();
  expect(process.cwd()).toBe(cwd);
  expect(launches[0]!.nonce).not.toBe(launches[1]!.nonce);
  for (const launch of launches)
    expect(launch).toMatchObject({
      role: "worker",
      researchId: f.research.research_id,
      workerId: f.worker.worker_id,
      dbPath: f.store.path,
      agentDir: join(f.root, "agent"),
    });
  expect(readRoleRuntime(f.store, ...f.runtimeKey)).toMatchObject({
    pid: process.pid,
  });
});

it("rejects a delayed register call after the runner ended instead of restoring its old runtime", async () => {
  const f = await fixture();
  const start = await processIdentity(process.pid);
  writeRoleRuntime(f.store, ...f.runtimeKey, {
    ...readRoleRuntime(f.store, ...f.runtimeKey)!,
    start_identity: start,
  });
  const pending = deferred<string>(),
    entered = deferred<void>();
  const original =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(readFile).mockImplementation(
    (...args: Parameters<typeof readFile>) => {
      if (args[0] === "/proc/" + process.pid + "/stat") {
        entered.resolve();
        return pending.promise;
      }
      return original.readFile(...args);
    },
  );
  const registration = f.internal.dispatch("late-register", "register", {
    actor: f.actor,
    pid: process.pid,
    process_start_identity: start,
  });
  await entered.promise;
  writeRoleRuntime(f.store, ...f.runtimeKey, {
    ...readRoleRuntime(f.store, ...f.runtimeKey)!,
    done: true,
    error: "Runner ended while registering",
  });
  const rejected = expect(registration).rejects.toThrow("stale");
  pending.resolve(
    await original.readFile("/proc/" + process.pid + "/stat", "utf8"),
  );
  await rejected;
  expect(readRoleRuntime(f.store, ...f.runtimeKey)).toMatchObject({
    done: true,
    error: "Runner ended while registering",
  });
  expect(
    f.store
      .events(f.research.research_id, 0)
      .some((event) => event.type === "role_registered"),
  ).toBe(false);
});

it.each([
  "failed",
  "interrupted",
  "cancelled",
  "completed",
  "abandoned",
] as const)(
  "preserves final failure evidence while keeping accepted Worker results immutable (%s)",
  async (status) => {
    const f = await fixture();
    const manager = SessionManager.create(
      f.worker.worktree_path,
      join(f.root, "agent", "sessions"),
    );
    manager.appendMessage(fauxAssistantMessage("Before exit"));
    const before = reference(manager);
    patchWorker(f.supervisor.service, f.worker.worker_id, {
      status,
      session: before,
    });
    const finishedAt = f.store.worker(
      f.research.research_id,
      f.worker.worker_id,
    ).finished_at;
    writeRoleRuntime(f.store, ...f.runtimeKey, {
      ...readRoleRuntime(f.store, ...f.runtimeKey)!,
      done: true,
    });
    const seq = f.store.getResearch(f.research.research_id).state_version;
    manager.appendMessage(
      fauxAssistantMessage("Final diagnostic", {
        stopReason: "error",
        errorMessage: "Provider failed",
      }),
    );
    const final = reference(manager);
    const saving = f.internal.dispatch("final-session", "session", {
      actor: f.actor,
      session: final,
    });
    if (status === "completed" || status === "abandoned") {
      await expect(saving).rejects.toThrow("immutable");
      expect(
        f.store.worker(f.research.research_id, f.worker.worker_id).session,
      ).toEqual(before);
    } else {
      await saving;
      expect(
        f.store.worker(f.research.research_id, f.worker.worker_id),
      ).toMatchObject({ status, session: final, finished_at: finishedAt });
      expect(
        f.store.snapshot(f.research.research_id, seq).workers[0]!.session,
      ).toEqual(before);
      expect(
        f.store.snapshot(f.research.research_id).workers[0]!.session,
      ).toEqual(final);
    }
  },
);

it.each(["failed", "interrupted", "completed"] as const)(
  "keeps Reviewer final diagnostics without rewriting accepted feedback (%s)",
  async (status) => {
    const f = await fixture();
    const manager = SessionManager.create(
      f.worker.worktree_path,
      join(f.root, "agent", "sessions"),
    );
    manager.appendMessage(fauxAssistantMessage("Before exit"));
    const before = reference(manager);
    const review = f.store.reviews(f.research.research_id)[0]!;
    f.store.mutate(f.research.research_id, "review_ended", (m) =>
      f.store.saveReview(m, { ...review, status, session: before }),
    );
    const actor: Actor = {
      role: "reviewer",
      worker_id: f.worker.worker_id,
      token: f.store.issueToken(
        f.research.research_id,
        "reviewer",
        f.worker.worker_id,
      ),
      nonce: "review-nonce",
    };
    writeRoleRuntime(
      f.store,
      f.research.research_id,
      "review:" + review.review_id,
      {
        ...readRoleRuntime(f.store, ...f.runtimeKey)!,
        ...actor,
        request_id: review.review_id,
        done: true,
        session: before,
      },
    );
    manager.appendMessage(
      fauxAssistantMessage("Final review failure", {
        stopReason: "error",
        errorMessage: "Review failed",
      }),
    );
    const final = reference(manager);
    await f.internal.dispatch("review-final-session", "session", {
      actor,
      session: final,
    });
    expect(f.store.reviews(f.research.research_id)[0]).toMatchObject({
      status,
      session: status === "completed" ? before : final,
    });
  },
);

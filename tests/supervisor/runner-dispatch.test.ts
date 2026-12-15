import {
  writeRoleRuntime,
  type RoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import type { Actor } from "../../src/supervisor/service.js";
import { workerFixture as worker } from "../support/research.js";
import { patchWorker } from "../support/worker-state.js";

import { it, expect, vi } from "vitest";
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { appendFile, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { readSessionLog } from "../../src/server/session-log.js";
import { reference } from "../../src/pi/context.js";

import { deferred, supervisorFixture } from "../support/supervisor.js";

import { Supervisor } from "../../src/supervisor/main.js";
import { processIdentity } from "../../src/process/identity.js";
import {
  useServiceFixture,
  passReview,
  bindWorker,
  dispatch,
} from "../support/service.js";

const { serviceFixture } = useServiceFixture();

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
  "records a failed Worker without clearing manual pause (other=%s)",
  async (otherActive) => {
    const f = await serviceFixture();
    const actor = await bindWorker(f);
    const supervisor = new Supervisor(f.db, f.s.research_id);
    f.db.mutate(f.s.research_id, "pause_fixture", (m) => {
      m.research.status = "paused";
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
    expect(f.db.getResearch(f.s.research_id).status).toBe("paused");
    const messages = () =>
      f.db.messages(f.s.research_id).filter((m) => m.kind === "worker_problem");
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

it("prevents an in-flight or retried evaluation from starting after cancellation", async () => {
  const f = await serviceFixture(),
    actor = await bindWorker(f),
    supervisor = new Supervisor(f.db, f.s.research_id);
  await passReview(f);
  const args = {
    actor,
    worker_id: f.w.worker_id,
    command: "node src/model.js",
  };
  const checking = deferred<void>();
  const resume = deferred<void>();
  const validate = supervisor.service.validateWorker.bind(supervisor.service);
  vi.spyOn(supervisor.service, "validateWorker").mockImplementationOnce(
    async (...params) => {
      checking.resolve();
      await resume.promise;
      return validate(...params);
    },
  );
  const cancelled = expect(
    supervisor.operations.submit("begin", "begin_evaluation", args),
  ).rejects.toMatchObject({ code: "request_cancelled" });
  await checking.promise;
  await dispatch(supervisor, "cancel", "cancel_evaluation_request", {
    actor,
    begin_request_id: "begin",
  });
  await cancelled;
  resume.resolve();
  await vi.waitFor(() => expect(supervisor.operations.size).toBe(0));
  expect(
    f.db.metadata("evaluation_cancelled:" + f.s.research_id + ":begin"),
  ).toBeUndefined();
  await expect(
    dispatch(supervisor, "begin", "begin_evaluation", args),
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
    m.research.status = "paused";
  });
  writeRoleRuntime(f.store, f.s.research_id, "researcher", {
    role: "researcher",
    token: f.store.issueToken(f.s.research_id, "researcher"),
    nonce: "researcher-old",

    pid: 999999999,
    start_identity: "gone",
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
  const launch = vi.spyOn(f.internal, "launch");
  const before = f.store.worker(f.s.research_id, f.w.worker_id);
  await f.internal.schedule();
  const after = f.supervisor.service.research();
  expect(after.researcher_refresh_count).toBe(0);
  expect(after.researcher_session).toEqual(source);
  expect(after.researcher_status).toBe("failed");
  expect(after.status).toBe("paused");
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
  writeRoleRuntime(f.db, f.s.research_id, "researcher", {
    role: "researcher",
    token: f.actor.token,
    nonce: "researcher-live",

    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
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
  const ref = reference(SessionManager.open(file, sessions, f.w.worktree_path));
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

it("fails the Researcher when its handoff cannot be saved", async () => {
  const f = await serviceFixture();
  const actor: Actor = {
    role: "researcher",
    token: f.db.issueToken(f.s.research_id, "researcher"),
    nonce: "researcher-storage",
  };
  writeRoleRuntime(f.db, f.s.research_id, "researcher", {
    role: "researcher",
    token: actor.token,
    nonce: actor.nonce!,
    pid: process.pid,
    start_identity: await processIdentity(process.pid),
    launched_at: Date.now(),
    exited_at: null,
  } satisfies RoleRuntime);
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

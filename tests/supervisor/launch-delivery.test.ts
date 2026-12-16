import { readRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { git, createWorktree } from "../../src/git.js";
import * as worktrees from "../../src/git.js";
import { reference, prepareReviewerBackground } from "../../src/pi/context.js";
import { researchTask } from "../../src/task/index.js";
import type { RunnerOptions } from "../../src/runner/main.js";
import { finishResearchRun } from "../../src/supervisor/recovery.js";
import { supervisorRunKey } from "../../src/supervisor/run-record.js";
import { deferred, supervisorFixture } from "../support/supervisor.js";

async function fixture() {
  const researcherExit = deferred<void>();
  const started: RunnerOptions[] = [];
  const f = await supervisorFixture({
    runRole: async (options) => {
      started.push(options);
      if (options.role === "researcher") {
        await Promise.race([
          researcherExit.promise,
          new Promise<void>((resolve) =>
            options.signal!.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          ),
        ]);
        if (!options.signal!.aborted)
          throw new Error("Researcher process exited");
      } else
        await new Promise<void>((resolve) =>
          options.signal!.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        );
    },
  });
  await git(f.root, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-qm",
    "Baseline",
  ]);
  const commit = (await git(f.root, ["rev-parse", "HEAD"])).trim();
  await mkdir(f.s.directory, { recursive: true });
  f.store.mutate(f.s.research_id, "configure", (m) => {
    m.research.baseline.commit = commit;
    f.store.saveWorker(m, { ...f.w, status: "failed" });
  });
  await f.internal.launch("researcher");
  await vi.waitFor(() => expect(started).toHaveLength(1));
  const runtime = readRoleRuntime(f.store, f.s.research_id, "researcher")!;
  const actor = {
    role: "researcher" as const,
    token: runtime.token,
    nonce: runtime.nonce,
  };
  f.store.mutate(f.s.research_id, "ready", (m) => {
    m.research.researcher_status = "idle";
  });
  const manager = SessionManager.create(
    f.s.directory,
    join(f.root, "agent", "sessions"),
  );
  manager.appendMessage({
    role: "user",
    content: "Direct the research",
    timestamp: Date.now(),
  });
  const calls = ["a", "b"].map((id) =>
    fauxToolCall(
      "launch_worker",
      {
        parent_worker_id: null,
        assignment: "Explore " + id,
        description: "Explore " + id,
      },
      { id },
    ),
  );
  manager.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  const launch = async (callId: string) => {
    const requestId = "launch:" + manager.getSessionId() + ":" + callId;
    const args = {
      actor,
      parent_worker_id: null,
      assignment: "Explore " + callId,
      description: "Explore " + callId,
      researcher_session_snapshot: reference(manager),
    };
    const accepted = (await f.internal.dispatch(requestId, "launch", args)) as {
      result: { worker_id: string };
    };
    return { workerId: accepted.result.worker_id, requestId, args };
  };
  const publish = async () =>
    f.internal.dispatch("publish-" + manager.getLeafId(), "session", {
      actor,
      session: reference(manager),
    });
  const result = async (
    callId: string,
    isError = false,
    publishResult = true,
  ) => {
    manager.appendMessage({
      role: "toolResult",
      toolCallId: callId,
      toolName: "launch_worker",
      content: [
        { type: "text", text: isError ? "Tool failed" : "Worker accepted" },
      ],
      isError,
      timestamp: Date.now(),
    });
    if (publishResult) await publish();
  };
  const exit = async () => {
    researcherExit.resolve();
    await vi.waitFor(() =>
      expect(f.store.getResearch(f.s.research_id).researcher_status).toBe(
        "failed",
      ),
    );
  };
  return { ...f, started, manager, launch, result, exit };
}

it("freezes each sibling snapshot once without scanning previous Workers on publication", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  const b = await f.launch("b");
  const allWorkers = vi.spyOn(f.store, "workers");
  await f.result("a");
  await f.result("b");
  const finalLeaf = f.manager.getLeafId();
  for (const { workerId } of [a, b])
    expect(
      f.store.worker(f.s.research_id, workerId).researcher_session_snapshot
        ?.leaf_id,
    ).toBe(finalLeaf);
  const singleWorker = vi.spyOn(f.store, "worker");
  f.manager.appendMessage(fauxAssistantMessage("Later discussion"));
  await f.internal.dispatch("later", "session", {
    actor: a.args.actor,
    session: reference(f.manager),
  });
  expect(singleWorker).not.toHaveBeenCalled();
  expect(allWorkers).not.toHaveBeenCalled();
});

it("keeps launches queued without creating a worktree until their own successful return is saved", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  await f.internal.schedule();
  const worker = f.store.worker(f.s.research_id, a.workerId);
  expect(worker.status).toBe("queued");
  await expect(access(worker.worktree_path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.started).toHaveLength(1);
  // A sibling call in the same assistant reply remains unanswered.
  await f.result("a");
  await f.internal.schedule();
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("running");
  expect(f.started.filter((role) => role.role === "worker")).toHaveLength(1);
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(1);
});

it.each(["missing", "tool-error"] as const)(
  "withdraws a %s launch, cleans its resources and refunds exactly once",
  async (mode) => {
    const f = await fixture();
    const a = await f.launch("a");
    const worker = f.store.worker(f.s.research_id, a.workerId);
    // Exercise cleanup of this launch's allocated Git resources too.
    await createWorktree(
      researchTask(f.store.getResearch(f.s.research_id)),
      worker,
    );
    if (mode === "missing") await f.exit();
    else await f.result("a", true);
    await vi.waitFor(async () => {
      await f.internal.schedule();
      expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("failed");
    });
    expect(
      f.store.worker(f.s.research_id, a.workerId).last_error?.operation,
    ).toBe("launch_worker");
    expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
    expect(
      f.store.hasReceipt(
        f.s.research_id,
        "worker_launch_failed",
        "launch-failed:" + a.workerId,
      ),
    ).toBe(true);
    await expect(access(worker.worktree_path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      (
        await git(f.root, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/heads/" + worker.branch,
        ])
      ).trim(),
    ).toBe("");
    await f.internal.schedule();
    expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
    if (mode === "tool-error")
      await expect(
        f.internal.dispatch(a.requestId, "launch", a.args),
      ).rejects.toMatchObject({ code: "launch_failed" });
  },
);

it("does not withdraw an executing call during pause or API suspension", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  f.store.mutate(f.s.research_id, "pause", (m) => {
    m.research.status = "paused";
    m.research.researcher_status = "api_error";
    m.research.pause_reason = "researcher_error";
  });
  await f.internal.schedule();
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("queued");
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(1);
  expect(f.started).toHaveLength(1);
});

it.each([false, true])(
  "uses an unpublished saved return when its caller exits (tool error: %s)",
  async (isError) => {
    const f = await fixture();
    const a = await f.launch("a");
    await f.internal.schedule();
    expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("queued");
    // The native writer saved this return, but its session publication was lost.
    await f.result("a", isError, false);
    await f.exit();
    await vi.waitFor(async () => {
      await f.internal.schedule();
      expect(f.store.worker(f.s.research_id, a.workerId).status).toBe(
        isError ? "failed" : "running",
      );
    });
    expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(
      isError ? 0 : 1,
    );
    expect(f.started.filter((role) => role.role === "worker")).toHaveLength(
      isError ? 0 : 1,
    );
  },
);

it("refunds a cancelled launch if its successful return is still missing when the Researcher exits", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  f.supervisor.service.requestWorkerStop(
    a.workerId,
    "User cancelled before confirmation",
    "cancel-before-return",
  );
  await f.internal.schedule();
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("cancelled");
  await f.exit();
  await vi.waitFor(async () => {
    await f.internal.schedule();
    expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
  });
  expect(
    f.store.hasReceipt(
      f.s.research_id,
      "worker_launch_failed",
      "launch-failed:" + a.workerId,
    ),
  ).toBe(true);
});

it("does not refund a cancelled Worker whose launch return was saved before its caller exited", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  f.supervisor.service.requestWorkerStop(
    a.workerId,
    "Cancelled before startup",
    "cancel-confirmed",
  );
  await f.internal.schedule();
  await f.result("a");
  await f.exit();
  await f.internal.schedule();
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("cancelled");
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(1);
  expect(
    f.store.hasReceipt(
      f.s.research_id,
      "worker_launch_failed",
      "launch-failed:" + a.workerId,
    ),
  ).toBe(false);
});

it("allows cancellation to finish while a failed launch's resources are being removed", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  await f.result("a", true);
  const entered = deferred<void>(),
    release = deferred<void>();
  const remove = worktrees.removeWorkerWorktree;
  vi.spyOn(worktrees, "removeWorkerWorktree").mockImplementation(
    async (...args) => {
      entered.resolve();
      await release.promise;
      return remove(...args);
    },
  );
  const scheduling = f.internal.schedule();
  try {
    await entered.promise;
    f.supervisor.service.requestWorkerStop(
      a.workerId,
      "Concurrent cancellation",
      "cancel-during-cleanup",
    );
    f.supervisor.service.finishWorkerStop(a.workerId);
  } finally {
    release.resolve();
  }
  await scheduling;
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("failed");
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
  expect(f.store.getResearch(f.s.research_id).status).toBe("running");
});

it("preserves a confirmed sibling when another launch is lost and allows its review reference", async () => {
  const f = await fixture();
  const a = await f.launch("a"),
    b = await f.launch("b");
  await f.result("b");
  await f.exit();
  await vi.waitFor(async () => {
    await f.internal.schedule();
    expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("failed");
  });
  expect(f.store.worker(f.s.research_id, b.workerId).status).toBe("running");
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(1);
  const internal = f.internal as typeof f.internal & {
    finalizeResearcherSnapshot(id: string): boolean;
  };
  expect(internal.finalizeResearcherSnapshot(b.workerId)).toBe(true);
  const background = await prepareReviewerBackground({
    source: f.store.worker(f.s.research_id, b.workerId)
      .researcher_session_snapshot!,
    cwd: f.s.directory,
    summarize: async () => "Research reference",
    keepRecentTokens: 10000,
  });
  expect(background.recentConversation).toContain("Worker accepted");
});

it.each([false, true])(
  "withdraws an unconfirmed launch during unified research shutdown (cancelled: %s)",
  async (cancelled) => {
    const f = await fixture();
    const a = await f.launch("a");
    if (cancelled) {
      f.supervisor.service.requestWorkerStop(
        a.workerId,
        "Cancelled before shutdown",
        "cancel-before-shutdown",
      );
      await f.internal.schedule();
    }
    await f.exit();
    const instance = "shutdown-fixture";
    f.store.mutate(f.s.research_id, "owner", (m) => {
      m.research.supervisor_instance_id = instance;
      // The fixture's injected role shares its Supervisor's PID.
      m.research.supervisor_pid = process.pid;
      f.store.saveSupervisorRun(supervisorRunKey(f.s.research_id, instance), {
        started_at: Date.now(),
      });
    });
    expect(
      await finishResearchRun(f.store, f.s.research_id, instance, "user_stop"),
    ).toBe(true);
    expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("failed");
    expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
    expect(
      f.store.hasReceipt(
        f.s.research_id,
        "worker_launch_failed",
        "launch-failed:" + a.workerId,
      ),
    ).toBe(true);
    expect(f.store.getResearch(f.s.research_id).status).toBe("stopped");
  },
);

it("rolls back the failure record, budget and receipt together when SQLite rejects the write", async () => {
  const f = await fixture();
  const a = await f.launch("a");
  f.store.db.exec(
    "CREATE TRIGGER reject_withdrawal BEFORE INSERT ON receipts WHEN NEW.kind='worker_launch_failed' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END",
  );
  expect(() => f.supervisor.service.failUndeliveredLaunch(a.workerId)).toThrow(
    "fixture write failure",
  );
  expect(f.store.worker(f.s.research_id, a.workerId).status).toBe("queued");
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(1);
  expect(
    f.store.hasReceipt(
      f.s.research_id,
      "worker_launch_failed",
      "launch-failed:" + a.workerId,
    ),
  ).toBe(false);
  f.store.db.exec("DROP TRIGGER reject_withdrawal");
  f.supervisor.service.failUndeliveredLaunch(a.workerId);
  expect(f.store.getResearch(f.s.research_id).worker_launches).toBe(0);
});

import { pendingResearcherMessages } from "../../src/runner/notification-inbox.js";
import { writeRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { runtimeFixture } from "../support/runtime.js";
import { workerToolOutput } from "../../src/roles/worker-output.js";
import { Queries, MAX_WORKER_LIST_CHARS } from "../../src/store/queries.js";
import { researchTask } from "../../src/task/index.js";
import { readMetrics } from "../../src/evaluation/metrics.js";

import { experimentRelativePath } from "../../src/worker-paths.js";
import { it, expect, vi } from "vitest";
import { mkdir, rm, writeFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { head, readCommittedText } from "../../src/git.js";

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

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  observation: unknown = ["stable", true],
) {
  await passReview(
    f,
    "execution-review-" + f.db.reviews(f.s.research_id).length,
  );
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
      auxiliary: { observation },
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

it.each(["completed", "abandoned"] as const)(
  "delivers the %s notice only once the next Worker can launch",
  async (status) => {
    const f = await serviceFixture();
    const { db, s, service, w, actor } = f;
    const rid = s.research_id;
    db.mutate(rid, "limit", (m) => {
      m.research.limits.max_concurrent_workers = 1;
    });
    const cleanup = (state: "pending" | "confirmed") =>
      writeRoleRuntime(db, rid, w.worker_id, {
        ...runtimeFixture("worker"),
        worker_id: w.worker_id,
        cleanup: { status: state },
      });
    cleanup("pending");
    if (status === "completed") await successfulExecution(f);
    await service.complete(
      w.worker_id,
      "Findings",
      deliverySession,
      "submit",
      status,
    );
    service.closeWorker(w.worker_id, deliverySession, "close");
    expect(db.worker(rid, w.worker_id).status).toBe(status);
    const saved = db.messages(rid, true);
    expect(saved).toMatchObject([
      { kind: status === "completed" ? "result" : "worker_abandoned" },
    ]);
    expect(service.reservedWorkerIds().has(w.worker_id)).toBe(true);
    expect(pendingResearcherMessages(db, rid)).toEqual([]);

    const input = service.message("Please check the results", "queue", "input");
    expect(pendingResearcherMessages(db, rid)).toMatchObject([
      { kind: "user" },
    ]);
    service.acknowledge([input.result.message_id], actor, "ack-input");

    cleanup("confirmed");
    const pending = pendingResearcherMessages(db, rid);
    expect(pending).toEqual(saved);
    service.acknowledge(
      pending.map((m) => m.message_id),
      actor,
      "ack",
    );
    const next = await service.launch(
      null,
      f.assignment,
      "Next proposal",
      null,
      "next",
      actor,
    );
    expect(next.result.worker_id).not.toBe(w.worker_id);
    expect(pendingResearcherMessages(db, rid)).toEqual([]);
  },
);

it.each(["completed", "abandoned"] as const)(
  "fails a run missing its log at archiving and still allows %s",
  async (status) => {
    const f = await serviceFixture();
    await passReview(f);
    const worker = f.w.worker_id;
    const run = async (number: number, keepLog: boolean) => {
      const { result: e } = await f.service.beginEvaluation(
        worker,
        "evaluate",
        "run-" + number,
      );
      f.service.evaluationProcess(
        e.evaluation_id,
        999999999,
        "test-exited-process",
      );
      await mkdir(e.output_directory);
      await writeFile(e.log_path, "started");
      if (!keepLog) await rm(e.log_path);
      await writeFile(
        join(e.output_directory, "metrics.json"),
        '{"primary":{"loss":0},"auxiliary":{"observation":"stable"}}',
      );
      return (
        await f.service.finishEvaluation(
          e.evaluation_id,
          0,
          null,
          "finish-" + number,
        )
      ).result;
    };
    const first = await run(1, false);
    expect(first.status).toBe("failed");
    expect(first.metrics).toBeNull();
    expect(first.error).toBe(
      `Missing evo-${worker}/run-1/execution.log. Do not clear the output directory or delete the pre-created log. Retry with a new run directory.`,
    );
    expect(first.output_commit).toBeTruthy();
    expect(first.archive_error).toBeNull();
    if (status === "completed")
      expect((await run(2, true)).status).toBe("succeeded");
    const { result } = await f.service.complete(
      worker,
      "Run 1 lost its log.",
      deliverySession,
      "submit",
      status,
    );
    expect(result.final_commit).toBeTruthy();
    if (status === "completed")
      expect(result.result?.selected_runs).toEqual([2]);
  },
);

it("keeps large measurements in Git and SQLite but sends paths to both roles", async () => {
  const f = await serviceFixture();
  const trace = "t".repeat(MAX_WORKER_LIST_CHARS);
  await successfulExecution(f, trace);
  const id = f.w.worker_id;
  const { result } = await f.service.complete(
    id,
    "Measured",
    deliverySession,
    "record",
    "completed",
  );
  f.service.closeWorker(id, deliverySession, "close");
  const detail = await new Queries(f.db, f.s.research_id).get(id);
  expect(detail.result!.auxiliary.observation).toEqual([trace]);
  const path = join(result.worktree_path, result.result_path!);
  expect(await readFile(path, "utf8")).toContain(trace);
  const gitPath = result.final_commit + ":" + result.result_path;
  for (const value of [result, detail]) {
    const reply = workerToolOutput(value);
    expect(reply.details).toMatchObject({
      result_path: value === result ? result.result_path : gitPath,
      result_omitted: expect.any(String),
    });
    expect(JSON.stringify(reply)).not.toContain(trace);
  }
  const notice = f.db
    .messages(f.s.research_id)
    .find((m) => m.kind === "result")!;
  expect(notice.text).toContain("Result file: " + gitPath);
  expect(notice.text).not.toContain(trace);
});

it("records an abandonment report without inventing measurements and preserves completion on a late stop", async () => {
  const f = await serviceFixture(1);
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  const report =
    '# Findings\nProbe refuted the hypothesis. No formal run. Quoted evidence: "worse".\n';
  await expect(
    f.service.complete(
      f.w.worker_id,
      report,
      session,
      "missing-result",
      "completed",
    ),
  ).rejects.toThrow();
  const recorded = await f.service.complete(
    f.w.worker_id,
    report,
    session,
    "abandon",
    "abandoned",
  );
  expect(recorded.result).toMatchObject({
    status: "abandoned",
    result: null,
    result_path: null,
  });
  expect(
    git(
      f.w.worktree_path,
      "show",
      recorded.result.final_commit +
        ":" +
        experimentRelativePath(f.w) +
        "/report.md",
    ),
  ).toBe(report.trim());
  expect(
    (
      await f.service.complete(
        f.w.worker_id,
        report,
        session,
        "abandon",
        "abandoned",
      )
    ).duplicate,
  ).toBe(true);
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Changed reason",
      session,
      "abandon",
      "abandoned",
    ),
  ).rejects.toThrow();
  f.service.requestWorkerStop(f.w.worker_id, "No longer needed", "late-stop");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toEqual([]);
  f.service.closeWorker(f.w.worker_id, session, "close");
  f.service.closeWorker(f.w.worker_id, session, "close");
  expect(f.db.worker(f.s.research_id, f.w.worker_id)).toMatchObject({
    status: "abandoned",
    result: null,
  });
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toMatchObject([
    {
      kind: "worker_abandoned",
      mode: "queue",
      text: `Worker ${f.w.worker_id} abandoned.
Description: ${f.w.description}
Branch: ${f.w.branch}
Final commit: ${recorded.result.final_commit}
Report: ${recorded.result.final_commit}:${f.w.branch}/report.md`,
    },
  ]);
  await expect(
    f.service.launch(
      f.w.worker_id,
      "Reuse",
      "Reuse abandoned",
      null,
      "invalid-parent",
      f.actor,
    ),
  ).rejects.toThrow();
});

it("does not let abandonment discard existing successful run evidence", async () => {
  const f = await serviceFixture();
  const execution = await successfulExecution(f);
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  await rm(execution.log_path);
  git(f.w.worktree_path, "add", "-A");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "missing log");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Not worth continuing",
      session,
      "abandon-missing-log",
      "abandoned",
    ),
  ).rejects.toThrow("execution.log");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
});

it("rejects intermediate code changes even if they are reverted while completion records are saved", async () => {
  const f = await serviceFixture();
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await successfulExecution(f);
  const source = join(f.w.worktree_path, "src/model.js");
  const original = await readFile(source, "utf8");
  const candidate = f.service.validateWorker.bind(f.service);
  let checks = 0;
  const spy = vi
    .spyOn(f.service, "validateWorker")
    .mockImplementation(async (...args) => {
      if (++checks === 2) {
        await writeFile(source, "// unmeasured concurrent change\n");
        git(f.w.worktree_path, "add", "src/model.js");
        git(f.w.worktree_path, "commit", "-qm", "concurrent change");
        await writeFile(source, original);
        git(f.w.worktree_path, "add", "src/model.js");
        git(f.w.worktree_path, "commit", "-qm", "revert concurrent change");
      }
      return candidate(...args);
    });
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Measured result",
      session,
      "concurrent-revert",
      "completed",
    ),
  ).rejects.toThrow("HEAD changed while recording");
  spy.mockRestore();
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
  ).toHaveLength(0);
});

it("does not resume completion after a database rollback", async () => {
  const f = await serviceFixture();
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await successfulExecution(f);
  const saveWorker = f.db.saveWorker.bind(f.db);
  const spy = vi
    .spyOn(f.db, "saveWorker")
    .mockImplementationOnce((m, worker) => {
      saveWorker(m, worker);
      throw new Error("simulated database write failure");
    });
  const complete = () =>
    f.service.complete(
      f.w.worker_id,
      "Measured result",
      session,
      "retry-database",
      "completed",
    );
  await expect(complete()).rejects.toThrow("simulated database write failure");
  spy.mockRestore();
  const savedCommit = await head(f.w.worktree_path);
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  expect(
    f.db
      .events(f.s.research_id, 0)
      .filter((event) => event.type === "result_recorded"),
  ).toHaveLength(0);
  await expect(complete()).rejects.toThrow("No successful runs");
  expect(await head(f.w.worktree_path)).toBe(savedCommit);
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
  ).toHaveLength(0);
});

it("reports completion storage failure without asking the Worker to repair files", async () => {
  const f = await serviceFixture();
  await successfulExecution(f);
  const commands = await import("../../src/resources/commands.js");
  const execute = commands.executeCommand;
  const spy = vi
    .spyOn(commands, "executeCommand")
    .mockImplementation((...args) => {
      if (args[0] === "git" && args[1]?.includes("commit"))
        return Promise.reject(new Error("Git write failed"));
      return execute(...args);
    });
  try {
    await expect(
      f.service.complete(
        f.w.worker_id,
        "Report",
        deliverySession,
        "save-report",
        "completed",
      ),
    ).rejects.toMatchObject({
      code: "agent_storage_failed",
      message: expect.stringContaining("Git write failed"),
    });
  } finally {
    spy.mockRestore();
  }
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  expect(await readFile(join(f.w.experiment_path, "report.md"), "utf8")).toBe(
    "Report\n",
  );
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.kind === "result"),
  ).toHaveLength(0);
});

it.each(["*.json", "evo-*/report.md", "evo-*/"])(
  "records a measured completion when project ignore rules match its documents (%s)",
  async (pattern) => {
    const f = await serviceFixture();
    await writeFile(
      join(f.w.worktree_path, ".gitignore"),
      "src/ignored.js\n.evoresearch/\n" + pattern + "\n",
    );
    git(f.w.worktree_path, "add", ".gitignore");
    git(f.w.worktree_path, "commit", "-qm", "declare generated files");
    await passReview(f, "ignored-documents-approved");
    const run = await measuredRun(f, "ignored-documents-run");

    const completed = (
      await f.service.complete(
        f.w.worker_id,
        "# Measured implementation\n\nSee the saved run outputs.",
        deliverySession,
        "ignored-documents-completed",
        "completed",
      )
    ).result;
    expect(completed.result).toMatchObject({
      selected_runs: [run.run_number],
      primary: { loss: 1 },
    });
    const records = experimentRelativePath(f.w);
    expect(
      JSON.parse(
        git(
          f.w.worktree_path,
          "show",
          completed.final_commit + ":" + records + "/result.json",
        ),
      ),
    ).toEqual(completed.result);
    expect(
      git(
        f.w.worktree_path,
        "show",
        completed.final_commit + ":" + records + "/report.md",
      ),
    ).toContain("# Measured implementation");
    expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  },
);

it("records and displays LFS-backed result and report content after a measured run", async () => {
  const f = await serviceFixture();
  git(f.w.worktree_path, "lfs", "install", "--local");
  await writeFile(
    join(f.w.worktree_path, ".gitattributes"),
    "metrics.json filter=lfs diff=lfs merge=lfs -text\n" +
      "result.json filter=lfs diff=lfs merge=lfs -text\n" +
      "report.md filter=lfs diff=lfs merge=lfs -text\n",
  );
  git(f.w.worktree_path, "add", ".gitattributes");
  git(
    f.w.worktree_path,
    "commit",
    "-qm",
    "store measurements and reports with LFS",
  );
  await passReview(f, "lfs-documents-approved");
  const run = await measuredRun(f, "lfs-documents-run");
  const completed = (
    await f.service.complete(
      f.w.worker_id,
      "# Measured implementation\n\nSee the saved run outputs.",
      deliverySession,
      "lfs-documents-completed",
      "completed",
    )
  ).result;
  expect(completed.result?.selected_runs).toEqual([run.run_number]);
  const { readArtifact } = await import("../../src/server/artifacts.js");
  for (const kind of ["report", "result"] as const) {
    const path =
      experimentRelativePath(f.w) +
      "/" +
      kind +
      (kind === "report" ? ".md" : ".json");
    expect(
      git(f.w.worktree_path, "show", completed.final_commit + ":" + path),
    ).toContain("version https://git-lfs.github.com/spec/v1");
    const content = await readCommittedText(
      f.repo,
      completed.final_commit,
      path,
    );
    expect(
      await readArtifact(f.db, f.s.research_id, {
        workerId: f.w.worker_id,
        kind,
        evaluationId: null,
      }),
    ).toBe(content);
    if (kind === "result")
      expect(JSON.parse(content)).toEqual(completed.result);
    else expect(content).toContain("# Measured implementation");
  }
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
});

it("cleanly returns to archived outputs and aggregates only runs on the delivered branch", async () => {
  const f = await serviceFixture();
  await passReview(f, "original-approval");
  const first = await measuredRun(f, "original-run", 1);
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "// other version\n",
  );
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "other version");
  await passReview(f, "other-approval");
  await measuredRun(f, "other-run", 9);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  expect(
    await stat(join(f.w.experiment_path, "run-2")).catch(() => null),
  ).toBeNull();
  // Run 1 remains committed; changing it is rejected even after rollback.
  await writeFile(join(first.output_directory, "checkpoint.pt"), "changed");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "tampered-return"),
  ).rejects.toThrow(/run files|checkpoint.pt/i);
  await writeFile(
    join(first.output_directory, "checkpoint.pt"),
    "checkpoint payload\n",
  );
  const third = await measuredRun(f, "returned-run", 3);
  expect(git(f.w.worktree_path, "rev-parse", third.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(f.db.reviews(f.s.research_id)).toHaveLength(2);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Returned version",
    deliverySession,
    "returned-complete",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [1, 3],
    primary: { loss: 2 },
  });
  expect(completed.result.final_commit).toBe(await head(f.w.worktree_path));
});

it("groups runs by the reviewed commit and respects a later rejection", async () => {
  const f = await serviceFixture();
  await passReview(f, "initial-approval");
  await measuredRun(f, "first-evidence-run", 1);
  await passReview(f, "evidence-approval");
  await measuredRun(f, "second-evidence-run", 3);
  const commit = await head(f.w.worktree_path);
  await acceptReview(
    f,
    f.w.worker_id,
    {
      reviewed_commit: commit,
      decision: "changes_requested",
      feedback: "An evaluation condition needs verification.",
      session: null,
    },
    "delivery-rejected",
  );
  await expect(
    f.service.complete(
      f.w.worker_id,
      "# Report",
      deliverySession,
      "rejected-completion",
      "completed",
    ),
  ).rejects.toThrow("review of this implementation requests changes");
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "rejected-run"),
  ).rejects.toThrow("require approval");
  await passReview(f, "delivery-approved");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "# New approval",
      deliverySession,
      "unmeasured-approval",
      "completed",
    ),
  ).rejects.toThrow("No successful runs");
  const measured = await measuredRun(f, "new-approval-run", 5);
  expect(measured.code_commit).toBe(commit);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Verified report",
    deliverySession,
    "verified-completion",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [3],
    primary: { loss: 5 },
  });
});

it.each(["completed", "abandoned"] as const)(
  "protects previously reviewed artifacts when closing as %s",
  async (status) => {
    const f = await serviceFixture();
    await passReview(f, "artifact-approval");
    const run = await measuredRun(f, "artifact-run");
    await passReview(f, "saved-artifact-review");
    await writeFile(join(run.output_directory, "checkpoint.pt"), "replacement");
    git(f.w.worktree_path, "add", experimentRelativePath(f.w));
    git(f.w.worktree_path, "commit", "-qm", "replace saved checkpoint");
    await expect(
      f.service.complete(
        f.w.worker_id,
        "# Report",
        deliverySession,
        "tampered-completion",
        status,
      ),
    ).rejects.toThrow(/run files|checkpoint.pt/i);
  },
);

it("discards rolled-back output from delivery while retaining run numbering and Git archives", async () => {
  const f = await serviceFixture();
  await passReview(f, "initial-review");
  const first = await measuredRun(f, "discarded-run", 9);
  git(f.w.worktree_path, "reset", "--hard", first.code_commit);
  expect(await stat(first.output_directory).catch(() => null)).toBeNull();
  const second = await measuredRun(f, "replacement-run", 1);
  expect(second.run_number).toBe(2);
  expect(second.code_commit).toBe(first.code_commit);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Replacement measurement",
    deliverySession,
    "replacement-complete",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [2],
    primary: { loss: 1 },
  });
  expect(
    git(
      f.w.worktree_path,
      "show",
      first.output_commit +
        ":" +
        experimentRelativePath(f.w) +
        "/run-1/metrics.json",
    ),
  ).toContain('"loss":9');
  expect(
    git(
      f.w.worktree_path,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/evoresearch/runs/",
    ),
  ).toContain(first.output_commit);
});

it("does not retry a failed output save during later validation or completion", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const run = (
    await f.service.beginEvaluation(f.w.worker_id, "evaluate", "save-failure")
  ).result;
  f.service.evaluationProcess(
    run.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(run.output_directory);
  await writeFile(run.log_path, "measurement finished\n");
  await writeFile(
    join(run.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 1 },
      auxiliary: { observation: "measured" },
    }),
  );
  const commands = await import("../../src/resources/commands.js");
  const execute = commands.executeCommand;
  const spy = vi
    .spyOn(commands, "executeCommand")
    .mockImplementation((...args) => {
      if (args[0] === "git" && args[1]?.includes("commit-tree"))
        return Promise.reject(new Error("Cannot create output commit"));
      return execute(...args);
    });
  try {
    await expect(
      f.service.finishEvaluation(
        run.evaluation_id,
        0,
        null,
        "save-failed-finish",
      ),
    ).rejects.toMatchObject({ code: "agent_storage_failed" });
  } finally {
    spy.mockRestore();
  }
  const finished = f.db.evaluation(f.s.research_id, run.evaluation_id);
  expect(finished).toMatchObject({
    status: "failed",
    output_commit: null,
    archive_error: "Cannot create output commit",
  });
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  await expect(f.service.validateWorker(f.w.worker_id)).rejects.toThrow(
    "Keep the worktree clean",
  );
  expect(await head(f.w.worktree_path)).toBe(run.code_commit);
  git(f.w.worktree_path, "add", "-f", run.output_directory);
  git(f.w.worktree_path, "commit", "-qm", "save files manually");
  await f.service.validateWorker(f.w.worker_id);
  await expect(
    f.service.complete(
      f.w.worker_id,
      "No accepted run",
      deliverySession,
      "cannot-complete",
      "completed",
    ),
  ).rejects.toThrow();
  expect(f.db.evaluation(f.s.research_id, run.evaluation_id)).toMatchObject({
    status: "failed",
    output_commit: null,
  });
});

it("keeps successful measurements across an ordinary failed repetition and saves its log", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "first-success", 1);
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "ordinary-failure",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "transient failure\n");
  const done = (
    await f.service.finishEvaluation(
      failed.evaluation_id,
      1,
      "transient failure",
      "ordinary-failure-finished",
    )
  ).result;
  expect(done).toMatchObject({
    status: "failed",
    output_commit: expect.any(String),
    metrics: null,
  });
  const third = await measuredRun(f, "third-success", 3);
  expect(git(f.w.worktree_path, "rev-parse", third.output_commit! + "^")).toBe(
    done.output_commit,
  );
  expect([first.code_commit, failed.code_commit, third.code_commit]).toEqual([
    first.code_commit,
    first.code_commit,
    first.code_commit,
  ]);
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toHaveLength(1);

  const completed = await f.service.complete(
    f.w.worker_id,
    "# Repeated measurements including a failed run",
    deliverySession,
    "complete-repeated-with-failure",
    "completed",
  );
  const result = completed.result.result!;
  expect(result.selected_runs).toEqual([first.run_number, third.run_number]);
  expect(result.primary.loss).toBe(2);
});

it("preserves prior runs after a workspace violation but excludes them from the repaired implementation", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const first = await measuredRun(f, "original-success", 1);
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "mutating-experiment",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "experiment changed source\n");
  await writeFile(
    join(failed.output_directory, "metrics.json"),
    JSON.stringify({
      primary: { loss: 0 },
      auxiliary: { observation: "invalid measurement" },
    }),
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "changed during experiment\n",
  );
  const rejected = (
    await f.service.finishEvaluation(
      failed.evaluation_id,
      0,
      null,
      "mutation-finished",
    )
  ).result;
  expect(rejected).toMatchObject({
    status: "failed",
    metrics: null,
    output_commit: null,
  });
  expect(await head(f.w.worktree_path)).toBe(first.output_commit);
  expect(f.db.evaluation(f.s.research_id, first.evaluation_id).status).toBe(
    "succeeded",
  );
  await writeFile(
    join(f.w.worktree_path, "src/model.js"),
    "repaired implementation\n",
  );
  git(f.w.worktree_path, "add", ".");
  git(
    f.w.worktree_path,
    "commit",
    "-qm",
    "repair implementation and preserve failed output",
  );
  await expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "unreviewed-repair"),
  ).rejects.toThrow("require approval");
  await passReview(f, "repaired-approved");
  const { selectResultRuns } =
    await import("../../src/evaluation/run-selection.js");
  const select = async () => {
    const { selected } = await selectResultRuns(
      f.w,
      await head(f.w.worktree_path),
      f.db.evaluations(f.s.research_id, f.w.worker_id),
      f.db.reviews(f.s.research_id, f.w.worker_id),
    );
    return selected.map((run) => run.run_number);
  };
  await expect(select()).rejects.toThrow("No successful runs");
  const third = await measuredRun(f, "repaired-success", 3);
  expect(await select()).toEqual([third.run_number]);
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  expect(await select()).toEqual([first.run_number]);
  expect(
    f.db.evaluation(f.s.research_id, failed.evaluation_id).output_commit,
  ).toBeNull();
});

it("completes the current HEAD's measured version after reset, not the last reviewed version", async () => {
  const f = await serviceFixture();
  await passReview(f, "version-a-approved");
  const first = await measuredRun(f, "version-a-first", 1);
  const second = await measuredRun(f, "version-a-second", 3);
  await writeFile(join(f.w.worktree_path, "src/model.js"), "version B\n");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "-qm", "implement version B");
  await passReview(f, "version-b-approved");
  const failed = (
    await f.service.beginEvaluation(
      f.w.worker_id,
      "evaluate",
      "version-b-failed",
    )
  ).result;
  f.service.evaluationProcess(
    failed.evaluation_id,
    999999999,
    "test-exited-process",
  );
  await mkdir(failed.output_directory);
  await writeFile(failed.log_path, "version B failed\n");
  await f.service.finishEvaluation(
    failed.evaluation_id,
    1,
    "evaluation failed",
    "version-b-finished",
  );
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Version B",
      deliverySession,
      "complete-version-b",
      "completed",
    ),
  ).rejects.toThrow(
    `No successful runs with saved outputs match HEAD ${await head(f.w.worktree_path)}. Run background_bash`,
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).final_commit).toBeNull();
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const strayFile = join(f.w.worktree_path, "uncommitted.tmp");
  await writeFile(strayFile, "unfinished work\n");
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Version A",
      deliverySession,
      "complete-dirty-a",
      "completed",
    ),
  ).rejects.toThrow("Keep the worktree clean");
  await rm(strayFile);
  const finished = (
    await f.service.complete(
      f.w.worker_id,
      "Deliver measured version A",
      deliverySession,
      "complete-clean-a",
      "completed",
    )
  ).result;
  expect(finished.result?.selected_runs).toEqual([
    first.run_number,
    second.run_number,
  ]);
  expect(finished.result?.primary.loss).toBe(2);
  expect(finished.final_commit).toBe(await head(f.w.worktree_path));
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
});

it("keeps one code commit across repetitions and reapproval of the same SHA, filtering outputs by HEAD", async () => {
  const f = await serviceFixture();
  await passReview(f, "first-approval");
  const first = await measuredRun(f, "first-repeat", 1);
  git(f.w.worktree_path, "reset", "--hard", first.code_commit);
  await passReview(f, "same-sha-approved-again");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const second = await measuredRun(f, "second-repeat", 3);
  expect(git(f.w.worktree_path, "rev-parse", first.output_commit! + "^")).toBe(
    first.code_commit,
  );
  expect(git(f.w.worktree_path, "rev-parse", second.output_commit! + "^")).toBe(
    first.output_commit,
  );
  expect(second.code_commit).toBe(first.code_commit);
  const { selectResultRuns } =
    await import("../../src/evaluation/run-selection.js");
  git(f.w.worktree_path, "reset", "--hard", first.output_commit!);
  const earlier = await selectResultRuns(
    f.w,
    await head(f.w.worktree_path),
    f.db.evaluations(f.s.research_id, f.w.worker_id),
    f.db.reviews(f.s.research_id, f.w.worker_id),
  );
  expect(earlier.selected.map((run) => run.run_number)).toEqual([1]);
  git(f.w.worktree_path, "reset", "--hard", second.output_commit!);
  const completed = await f.service.complete(
    f.w.worker_id,
    "# Repeated measurements",
    deliverySession,
    "repeated-completion",
    "completed",
  );
  expect(completed.result.result).toMatchObject({
    selected_runs: [1, 2],
    primary: { loss: 2 },
  });
});

it("rejects non-finite auxiliary JSON numbers", async () => {
  const f = await serviceFixture();
  expect(() =>
    readMetrics(
      '{"primary":{"loss":0},"auxiliary":{"observation":{"overflow":[1,1e999]}}}',
      { task: researchTask(f.s) },
    ),
  ).toThrow("auxiliary.observation.overflow[1] is Infinity");
});

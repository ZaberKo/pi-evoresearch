import { patchWorker } from "../support/worker-state.js";
import { experimentRelativePath } from "../../src/worker-paths.js";

import { it, expect } from "vitest";
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { ResearchService, type Actor } from "../../src/supervisor/service.js";
import { Queries } from "../../src/store/queries.js";
import { git } from "../support/git.js";
import { useServiceFixture, passReview } from "../support/service.js";

const { directory, database, research, serviceFixture } = useServiceFixture();

async function successfulExecution(
  f: Awaited<ReturnType<typeof serviceFixture>>,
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

it.each([null, "user", "researcher_error"] as const)(
  "keeps stopped research read-only with pause reason %s",
  async (reason) => {
    const root = await directory();
    const db = database(root);
    const s = research(root);
    s.pause_reason = reason;
    s.status = "stopped";
    s.researcher_status = "stopped";
    s.limits.max_walltime = 0;
    db.createResearch(s);
    await mkdir(s.directory, { recursive: true });
    const service = new ResearchService(db, s.research_id);
    const actor: Actor = {
      role: "researcher",
      token: db.issueToken(s.research_id, "researcher"),
    };
    const before = db.getResearch(s.research_id);
    expect(() => service.pause()).toThrow("stopped and is read-only");
    expect(() => service.resume()).toThrow("stopped and is read-only");
    expect(() => service.message("continue", "queue", "late-message")).toThrow(
      "stopped and is read-only",
    );
    await expect(
      service.launch(
        null,
        "Investigate",
        "Proposal",
        null,
        "late-launch",
        actor,
      ),
    ).rejects.toThrow("stopped and is read-only");
    await expect(
      service.refresh("Continue researching", "late-refresh", actor),
    ).rejects.toThrow("stopped and is read-only");
    expect(db.getResearch(s.research_id)).toEqual(before);
    expect(db.messages(s.research_id)).toEqual([]);
    expect(db.workers(s.research_id)).toEqual([]);
    expect(await readdir(s.directory)).toEqual([]);
  },
);

it("starts only queued Workers without exposing arbitrary field updates", async () => {
  const f = await serviceFixture();
  const accepted = await f.service.launch(
    null,
    "Investigate a second direction",
    "Second proposal",
    null,
    "launch-second",
    f.actor,
  );
  const workerId = accepted.result.worker_id;
  const before = f.db.worker(f.s.research_id, workerId);
  const started = f.service.markWorkerStarted(workerId);
  expect(started.result).toEqual({ ...before, status: "running" });
  expect(f.db.worker(f.s.research_id, workerId)).toEqual(started.result);
  for (const status of [
    "running",
    "reviewing",
    "failed",
    "completed",
  ] as const) {
    patchWorker(f.service, workerId, { status });
    const recorded = f.db.worker(f.s.research_id, workerId);
    expect(() => f.service.markWorkerStarted(workerId)).toThrow(
      "Only a queued Worker can be started",
    );
    expect(f.db.worker(f.s.research_id, workerId)).toEqual(recorded);
  }
});

it("keeps cancellation active until confirmed, with one notification and no replacement by a late failure", async () => {
  const f = await serviceFixture();
  await passReview(f);
  const reviews = f.db.reviews(f.s.research_id);
  const candidate = await f.service.validateWorker(f.w.worker_id);
  // Cancellation can overtake Git validation that began before the request.
  const lateExecution = expect(
    f.service.beginEvaluation(f.w.worker_id, "evaluate", "late-execution"),
  ).rejects.toThrow("Worker no longer active");
  f.service.requestWorkerStop(
    f.w.worker_id,
    "Sibling evidence refutes this direction",
    "cancel",
  );
  await lateExecution;
  expect(() =>
    f.service.startReview(f.w.worker_id, candidate, "late-review", "reviewer"),
  ).toThrow("Worker status is cancelling");
  expect(f.db.reviews(f.s.research_id, f.w.worker_id)).toEqual(reviews);
  expect(f.db.evaluations(f.s.research_id, f.w.worker_id)).toEqual([]);
  f.service.requestWorkerStop(
    f.w.worker_id,
    "Sibling evidence refutes this direction",
    "cancel",
  );
  f.service.workerProblem(f.w.worker_id, "Aborted", "failed", "worker", "run");
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("cancelling");
  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "worker",
    leaf_id: "final",
    last_entry_id: "final",
    branch_hash: "0".repeat(64),
  };
  await expect(
    f.service.complete(
      f.w.worker_id,
      "Late report",
      session,
      "late",
      "abandoned",
    ),
  ).rejects.toThrow("Current status: cancelling");
  f.service.finishWorkerStop(f.w.worker_id);
  f.service.finishWorkerStop(f.w.worker_id);
  const worker = f.db.worker(f.s.research_id, f.w.worker_id);
  expect(worker.status).toBe("cancelled");
  expect(worker.finished_at).not.toBeNull();
  expect(worker.cancellation?.reason).toContain("Sibling evidence");
  expect(
    f.db.messages(f.s.research_id).filter((m) => m.worker_id === f.w.worker_id),
  ).toMatchObject([
    {
      kind: "worker_cancelled",
      text: `Worker ${worker.worker_id} cancelled by the Researcher.
Description: ${worker.description}
Branch: ${worker.branch}
Worktree: ${worker.worktree_path}
Reason: ${worker.cancellation!.reason}`,
    },
  ]);
});

it("keeps the full diagnostic locally while limiting failure notification detail", async () => {
  const f = await serviceFixture();
  const diagnostic =
    "Storage unavailable:\n<raw_error>\n" +
    "detail ".repeat(1000) +
    "\n</raw_error>";
  f.service.workerProblem(
    f.w.worker_id,
    diagnostic,
    "failed",
    "supervisor",
    "start_worker",
  );
  expect(f.db.worker(f.s.research_id, f.w.worker_id).last_error?.message).toBe(
    diagnostic,
  );
  const notice = f.db
    .messages(f.s.research_id)
    .find((m) => m.kind === "worker_problem")!;
  expect(notice.text).toContain(
    `Reason: ${diagnostic.slice(0, 1600)}…\n</raw_error>\nCheck last_error in get_worker for details.`,
  );
  expect(notice.text).not.toContain("<last_response>");
});

it("labels and preserves the Worker's last response on failure", async () => {
  const f = await serviceFixture();
  const response = "## Notes\nThe check was `a < b && b > c`.";
  f.service.workerProblem(
    f.w.worker_id,
    "Missing result",
    "failed",
    "worker",
    "run",
    response,
  );
  const notice = f.db
    .messages(f.s.research_id)
    .find((m) => m.kind === "worker_problem")!;
  const diagnostic = `Missing result

Worker's last response before failure:
<last_response>
${response}
</last_response>`;
  expect(notice.text).toBe(`Worker ${f.w.worker_id} failed.
Description: ${f.w.description}
Branch: ${f.w.branch}
Worktree: ${f.w.worktree_path}
Stage: run
Reason: ${diagnostic}`);
  expect(f.db.worker(f.s.research_id, f.w.worker_id).last_error?.message).toBe(
    diagnostic,
  );
});

it.each([
  ["interrupted", "check_worker_exit", "interrupted"],
  ["running", "start_reviewer", "is still running after a review failure"],
] as const)(
  "identifies the Worker before the %s diagnostic",
  async (status, stage, outcome) => {
    const f = await serviceFixture();
    f.service.workerProblem(
      f.w.worker_id,
      "Process exited",
      status,
      "supervisor",
      stage,
    );
    const notice = f.db
      .messages(f.s.research_id)
      .find((m) => m.kind === "worker_problem");
    expect(notice?.text).toBe(`Worker ${f.w.worker_id} ${outcome}.
Description: ${f.w.description}
Branch: ${f.w.branch}
Worktree: ${f.w.worktree_path}
Stage: ${stage}
Reason: Process exited`);
  },
);

it("explains quoted null and unknown parent IDs without regex errors or accepting a proposal", async () => {
  const f = await serviceFixture();
  const launch = (parent: string | null) =>
    f.service.launch(
      parent,
      f.assignment,
      "Explore the proposal",
      null,
      "invalid-parent:" + parent,
      f.actor,
    );
  await expect(launch("null")).rejects.toThrow(
    'pass JSON null without quotes: "parent_worker_id": null',
  );
  for (const parent of ["baseline", "", "not-a-worker", "a01b89cdefgh"]) {
    await expect(launch(parent)).rejects.toThrow("Unknown worker: " + parent);
  }
  await expect(launch(undefined as unknown as null)).rejects.toThrow(
    "parent_worker_id is required",
  );
  expect(f.db.workers(f.s.research_id)).toHaveLength(1);
  expect(f.db.getResearch(f.s.research_id).worker_launches).toBe(1);
});

it("stores description independently of arbitrary assignment Markdown", async () => {
  const f = await serviceFixture();
  const assignment =
    "No heading is required.\n\n## 任意结构\nThe Worker chooses implementation details.";
  const description = "Investigate reuse of repeated computation";
  await expect(
    f.service.launch(
      null,
      assignment,
      "",
      f.source,
      "empty-description",
      f.actor,
    ),
  ).rejects.toThrow("description");
  const accepted = await f.service.launch(
    null,
    assignment,
    description,
    f.source,
    "explicit-description",
    f.actor,
  );
  const stored = f.db.worker(f.service.researchId, accepted.result.worker_id);
  expect(stored.description).toBe(description);
  expect(stored.assignment.content).toBe(assignment);
});

it("allows an already-issued launch tool to finish during a global pause", async () => {
  const f = await serviceFixture();
  f.service.pause("pause-before-launch-finished");
  const accepted = await f.service.launch(
    null,
    f.assignment,
    "Previously requested Worker",
    f.source,
    "launch-during-pause",
    f.actor,
  );
  expect(f.service.research().status).toBe("paused");
  expect(f.db.worker(f.s.research_id, accepted.result.worker_id).status).toBe(
    "queued",
  );
});

it("lets the final accepted Worker finish after the proposal budget is reached", async () => {
  const f = await serviceFixture(1);
  expect(f.w.branch).toBe("evo-" + f.w.worker_id);
  expect(git(f.w.worktree_path, "symbolic-ref", "--short", "HEAD")).toBe(
    f.w.branch,
  );
  expect(f.service.research().status).toBe("running");
  const e = await successfulExecution(f);
  const report = experimentRelativePath(f.w) + "/report.md";
  const reportText = "Completed full run; consider a follow-up.";

  const session = {
    file_path: "/native/worker.jsonl",
    session_id: "native",
    leaf_id: "last",
    last_entry_id: "last",
    branch_hash: "0".repeat(64),
  };
  await expect(
    f.service.complete(
      f.w.worker_id,
      "  \n",
      session,
      "empty-report",
      "completed",
    ),
  ).rejects.toThrow("report");
  // Rejected attempts above must not have written or committed a report.
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  expect(git(f.w.worktree_path, "log", "--format=%s", "--", report)).toBe("");
  const measuredCommit = git(f.w.worktree_path, "rev-parse", "HEAD");
  const completion = (
    await f.service.complete(
      f.w.worker_id,
      reportText,
      session,
      "complete-1",
      "completed",
    )
  ).result;
  // The runtime generates and commits result + report atop the committed runs.
  expect(completion.final_commit).not.toBe(measuredCommit);
  expect(
    git(f.w.worktree_path, "rev-parse", completion.final_commit + "^"),
  ).toBe(measuredCommit);
  expect(completion).toMatchObject({
    worker_id: f.w.worker_id,
    branch: f.w.branch,
    worktree_path: f.w.worktree_path,
    experiment_path: f.w.experiment_path,
    report_path: report,
    result_path: experimentRelativePath(f.w) + "/result.json",
    result: { ...{ primary: { loss: 0 } }, selected_runs: [1] },
  });
  expect(
    JSON.parse(
      await readFile(join(f.w.experiment_path, "result.json"), "utf8"),
    ),
  ).toEqual(completion.result);
  expect(completion.result?.auxiliary.observation).toEqual([["stable", true]]);
  expect(completion.final_commit).toBe(
    git(f.w.worktree_path, "rev-parse", "HEAD"),
  );
  expect(
    git(f.w.worktree_path, "show", completion.final_commit + ":" + report),
  ).toBe(reportText);
  expect(
    git(f.w.worktree_path, "log", "--format=%s", "--", report).split("\n"),
  ).toEqual(["Record result and report for Worker " + f.w.worker_id]);
  expect(git(f.w.worktree_path, "status", "--porcelain")).toBe("");
  const queries = new Queries(f.db, f.s.research_id);
  expect(await queries.get(f.w.worker_id)).toMatchObject({
    status: "running",
    final_commit: completion.final_commit,
    result: null,
  });
  const closed = f.service.closeWorker(f.w.worker_id, session, "closed-1");
  expect(await queries.get(f.w.worker_id)).toMatchObject({
    status: "completed",
    final_commit: completion.final_commit,
    result: completion.result,
  });
  const result = f.db.worker(f.s.research_id, f.w.worker_id);
  expect(result.status).toBe("completed");
  expect(f.db.messages(f.s.research_id).find((m) => m.kind === "result")?.text)
    .toBe(`Worker ${result.worker_id} completed.
Description: ${result.description}
Branch: ${result.branch}
Final commit: ${result.final_commit}
Worktree: ${result.worktree_path}
Report: ${join(result.experiment_path, "report.md")}
Result: ${JSON.stringify(result.result)}`);
  expect(f.db.events(f.s.research_id, closed.seq - 1)[0]?.type).toBe(
    "worker_completed",
  );
  expect(f.service.research().status).toBe("running");
  expect(f.service.frontier().map((w) => w.worker_id)).toEqual([f.w.worker_id]);
  expect(f.db.evaluation(f.s.research_id, e.evaluation_id).status).toBe(
    "succeeded",
  );
  expect(() => f.service.resume()).toThrow("already running");
});

it("treats max_concurrent_workers as temporary capacity and applies each configured limit independently", async () => {
  const f = await serviceFixture();
  f.db.mutate(f.s.research_id, "limit", (m) => {
    m.research.limits.max_concurrent_workers = 1;
  });
  await expect(
    f.service.launch(
      null,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "launch-2",
      f.actor,
    ),
  ).rejects.toThrow("capacity");
  expect(f.service.research().status).toBe("running");
  patchWorker(f.service, f.w.worker_id, { status: "failed" });
  const next = await f.service.launch(
    null,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "launch-2",
    f.actor,
  );
  expect(next.result.worker_id).not.toBe(f.w.worker_id);
});

it("replays an accepted assignment after budget exhaustion", async () => {
  const f = await serviceFixture(1);
  const retry = await f.service.launch(
    null,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "launch-1",
    f.actor,
  );
  expect(retry.duplicate).toBe(true);
  expect(retry.result.worker_id).toBe(f.w.worker_id);
  expect(f.service.research().worker_launches).toBe(1);
});

it("rejects new proposals after the wall deadline without pausing accepted work", async () => {
  const f = await serviceFixture();
  f.db.mutate(f.s.research_id, "deadline", (m) => {
    m.research.limits.max_walltime = 0.001;
    m.research.created_at = Date.now() - 1000;
  });
  await expect(
    f.service.launch(
      null,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "new",
      f.actor,
    ),
  ).rejects.toThrow("budget exhausted");
  expect(f.service.research().pause_reason).toBeNull();
  expect(f.db.worker(f.s.research_id, f.w.worker_id).status).toBe("running");
  expect(
    f.db
      .messages(f.s.research_id)
      .some((m) => m.kind === "pause" && m.role === "researcher"),
  ).toBe(false);
});

it("inherits the parent's fixed delivery commit and keeps null dispatch on the imported baseline", async () => {
  const f = await serviceFixture();
  const completed = git(f.w.worktree_path, "rev-parse", "HEAD");
  patchWorker(f.service, f.w.worker_id, {
    status: "completed",
    final_commit: completed,
    session: {
      file_path: "native.jsonl",
      session_id: "native",
      leaf_id: "last",
      last_entry_id: "last",
      branch_hash: "0".repeat(64),
    },
  });
  git(
    f.w.worktree_path,
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "metadata-only revision",
  );
  expect(git(f.w.worktree_path, "rev-parse", "HEAD")).not.toBe(completed);
  const child = await f.service.launch(
    f.w.worker_id,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "from-parent",
    f.actor,
  );
  expect(
    f.db.worker(f.s.research_id, child.result.worker_id).parent_commit,
  ).toBe(completed);
  await writeFile(join(f.w.worktree_path, "src/model.js"), "unmeasured code");
  git(f.w.worktree_path, "add", "src/model.js");
  git(f.w.worktree_path, "commit", "--quiet", "-m", "unmeasured change");
  await expect(
    f.service.launch(
      f.w.worker_id,
      f.assignment,
      "Explore the assigned research direction",
      f.source,
      "changed-parent",
      f.actor,
    ),
  ).rejects.toThrow("changed after completion");
  git(
    f.repo,
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "advance user branch",
  );
  const fresh = await f.service.launch(
    null,
    f.assignment,
    "Explore the assigned research direction",
    f.source,
    "fresh-baseline",
    f.actor,
  );
  expect(
    f.db.worker(f.s.research_id, fresh.result.worker_id).parent_commit,
  ).toBe(f.s.baseline.commit);
});

it("previews long replies in the notification while retaining the original in Worker history", async () => {
  const f = await serviceFixture();
  const long = "a".repeat(4000) + "tail";
  f.service.workerProblem(
    f.w.worker_id,
    "<raw_error>\nfailed\n</raw_error>",
    "running",
    "worker",
    "run",
    long,
  );
  const [notice] = f.db
    .messages(f.s.research_id)
    .filter((m) => m.kind === "worker_problem");
  expect(notice!.text).toContain("Reason:\n<raw_error>");
  expect(notice!.text).toContain("…\n</last_response>");
  expect(notice!.text).not.toContain("tail");
  expect(notice!.text).not.toContain("Worker session");
  expect(
    f.db.worker(f.s.research_id, f.w.worker_id).last_error?.message,
  ).toContain(long);
  f.service.workerProblem(
    f.w.worker_id,
    "failure",
    "failed",
    "worker",
    "run",
    " \n",
  );
  expect(f.db.messages(f.s.research_id).at(-1)?.text).not.toContain(
    "<last_response>",
  );
});

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeConfig } from "../config/index.js";
import { aggregateResult } from "../evaluation/result.js";
import { selectResultRuns } from "../evaluation/run-selection.js";
import { saveWorkerRecords } from "../evaluation/worker-records.js";
import { createWorktree, git, head } from "../git.js";
import { reference } from "../pi/session-records.js";
import type {
  Research,
  ExperimentResult,
  TaskLimits,
  Worker,
} from "../protocol/index.js";
import { TERMINAL_WORKERS } from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { id } from "../util.js";
import { researchTask } from "../task/index.js";
import { addFixtureRuns } from "./fixture-runs.js";
import {
  finishWorkerSession,
  recordWorkerActivity,
  seedFixtureReview,
  seedResearcherSession,
  seedWorkerSession,
  workerConversation,
} from "./fixture-sessions.js";
import { researchFixtureDocuments } from "./fixture-spec.js";
import { fixtureWorkers, fixtureWorkerIntervals } from "./fixture-workers.js";
import { saveWorkerArtifact, seedBaseline } from "./fixture-artifacts.js";
import {
  seedWorkerHistory,
  stressWorkerTotal,
} from "./fixture-worker-history.js";

export type FixtureSize = "standard" | "10k";

/** Write one scenario in the order its records become visible in history. */
export async function seedFixtureData(
  store: Store,
  directory: string,
  size: FixtureSize = "standard",
) {
  const researchId = id();
  const historicalIntervals =
    size === "10k"
      ? fixtureWorkerIntervals(stressWorkerTotal - fixtureWorkers.length, 9, 33)
      : [];
  // Allow enough time for the complete Git-backed examples to finish before
  // the next proposal starts, even when the gaps and number of examples change.
  const demoIntervals = fixtureWorkerIntervals(fixtureWorkers.length, 105, 195);
  const limits: TaskLimits = {
    max_concurrent_workers: 4,
    max_proposals: size === "10k" ? null : 30,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const started =
    Date.now() -
    Math.max(
      3_600_000,
      demoIntervals.reduce((sum, gap) => sum + gap, 0),
    );
  const config = mergeConfig();
  const { repo, branch, baseline } = await seedBaseline(directory);
  const research: Research = {
    research_id: researchId,
    directory,
    ...researchFixtureDocuments({
      path: join(repo, "research.md"),
      raw: "# Disposable research fixture",
      hash: "demo",
      comparison_hash: "demo",
      repo,
      base_branch: branch,
      title:
        size === "10k"
          ? "Model architecture search (10k demo)"
          : "Model architecture search (demo)",

      primary: [
        {
          key: "accuracy",
          direction: "max",
          description: "Validation accuracy",
        },
        {
          key: "latency_ms",
          direction: "min",
          description: "Median inference latency",
        },
        { key: "memory_mb", direction: "min", description: "Peak memory" },
      ],
      auxiliary: [
        {
          key: "p95_latency_ms",
          direction: "min",
          description: "95th percentile inference latency",
        },
        { key: "notes", description: "Observed behavior" },
      ],
      limits,
    }),
    baseline,
    config,
    status: "running",
    pause_reason: null,
    created_at:
      started - historicalIntervals.reduce((sum, gap) => sum + gap, 0),
    state_version: 1,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    supervisor_url: null,
    supervisor_instance_id: id(),
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  };
  for (const document of [
    research.research_instructions,
    research.research_specification,
  ])
    await writeFile(document.file_path, document.content);
  await git(repo, ["add", "research.md", "research_spec.json"]);
  await git(repo, ["commit", "--quiet", "-m", "Record demo research task"]);
  baseline.commit = await head(repo);
  store.createResearch(research);
  if (historicalIntervals.length)
    seedWorkerHistory(store, research, historicalIntervals);
  const conversations = [seedResearcherSession(store, research)];
  const workers: Worker[] = [];
  let nextCreatedAt = started;
  for (const [i, scenario] of fixtureWorkers.entries()) {
    const { status, description, note } = scenario;
    const workerId = id();
    const parent =
      scenario.parent === undefined ? undefined : workers[scenario.parent];
    const worktree = join(directory, workerId);
    const experiment = join(worktree, "evo-" + workerId);
    const createdAt = nextCreatedAt;
    nextCreatedAt += demoIntervals[i]!;
    const finished = TERMINAL_WORKERS.has(status);
    const evaluates = [
      "completed",
      "failed",
      "evaluating",
      "api_error",
    ].includes(status);
    const worker: Worker = {
      worker_id: workerId,
      research_id: researchId,
      parent_worker_id: parent?.worker_id ?? null,
      parent_commit: parent?.final_commit ?? baseline.commit,
      status: "running",
      description,
      assignment: {
        file_path: join(experiment, "assignment.md"),
        content:
          "# " +
          description +
          "\n\nImplement this proposal on top of the parent. Compare accuracy, latency and memory using the fixed validation split.",
      },
      worktree_path: worktree,
      branch: "demo/" + workerId,
      experiment_path: experiment,
      created_at: createdAt,
      finished_at: null,
      final_commit: null,
      report: null,
      result: null,
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
    };
    await createWorktree(researchTask(research), worker);
    await mkdir(experiment);
    await writeFile(worker.assignment.file_path, worker.assignment.content);
    await writeFile(
      join(worktree, "model.json"),
      JSON.stringify({ architecture: description }),
    );
    let codeCommit = await saveWorkerArtifact(
      worker,
      ".",
      "Prepare demo proposal: " + description,
    );
    const session = seedWorkerSession(directory, worker);
    worker.session = reference(session);
    store.mutate(researchId, "worker_changed", (m) => {
      m.research.worker_launches++;
      store.saveWorker(m, worker);
    });
    const primary = scenario.primary ?? {
      accuracy: 0.83,
      latency_ms: 24,
      memory_mb: 430,
    };
    const measurements =
      evaluates && status !== "evaluating"
        ? {
            selected_runs: i === 0 ? [2, 3] : [1],
            primary,
            auxiliary: {
              p95_latency_ms: Number(
                (primary.latency_ms! * 1.18 + 1 + (i % 4)).toFixed(1),
              ),
              notes: (i === 0 ? [2, 3] : [1]).map((number) =>
                i === 0 ? { repeat: number, observation: note } : note,
              ),
            },
          }
        : null;
    let result: ExperimentResult | null = null;
    if (evaluates || status === "reviewing") {
      worker.status = "reviewing";
      store.mutate(researchId, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
      if (i === 0 || status === "reviewing") {
        seedFixtureReview(store, worker, {
          directory,
          codeCommit,
          decision: "changes_requested",
          feedback:
            status === "reviewing"
              ? "Padding tokens must be excluded from the attention mask. Fix the mask, then request another review."
              : "Keep the baseline validation split in the evaluation script.",
          createdAt: createdAt + 1_000,
        });
        worker.status = "running";
        store.mutate(researchId, "worker_changed", (m) =>
          store.saveWorker(m, worker),
        );
        await writeFile(
          join(worktree, "model.json"),
          JSON.stringify({ architecture: description, review_fix: true }),
        );
        codeCommit = await saveWorkerArtifact(
          worker,
          "model.json",
          "Address demo review feedback",
        );
        worker.status = "reviewing";
        store.mutate(researchId, "worker_changed", (m) =>
          store.saveWorker(m, worker),
        );
      }
      const currentReview = seedFixtureReview(store, worker, {
        directory,
        codeCommit,
        decision: status === "reviewing" ? null : "approved",
        feedback:
          status === "reviewing"
            ? "I am checking the revised padding mask against the original validation rules."
            : "The implementation keeps the evaluation split fixed.",
        createdAt: createdAt + 4_000,
      });
      if (currentReview) conversations.push(currentReview);
    }
    if (evaluates) {
      const runs = await addFixtureRuns(
        store,
        worker,
        codeCommit,
        measurements,
      );
      if (status === "completed") {
        const { selected } = await selectResultRuns(
          worker,
          await head(worktree),
          runs,
          store.reviews(researchId, workerId),
        );
        result = aggregateResult(
          researchTask(research),
          selected.map((run) => ({
            number: run.run_number,
            metrics: run.metrics!,
          })),
        );
      }
    }
    worker.status = status;
    if (
      status === "failed" ||
      status === "interrupted" ||
      status === "api_error"
    )
      worker.last_error = {
        source: status === "interrupted" ? "supervisor" : "worker",
        operation:
          status === "api_error"
            ? "model_request"
            : status === "interrupted"
              ? "shutdown"
              : "run",
        occurred_at: new Date(createdAt + 95_000).toISOString(),
        message:
          status === "api_error"
            ? "HTTP 429: Demo Worker quota exhausted."
            : note,
      };
    if (status === "cancelled") {
      worker.cancellation = { reason: note, requested_at: createdAt + 90_000 };
      worker.status = "cancelling";
      store.mutate(researchId, "worker_cancelling", (m) =>
        store.saveWorker(m, worker),
      );
      worker.status = "cancelled";
    }
    if (finished) {
      worker.finished_at = createdAt + 95_000;
      if (status === "completed" || status === "abandoned") {
        worker.session = finishWorkerSession(session, worker);
        worker.result = result;
        const reportText =
          "# " +
          description +
          "\n\n" +
          note +
          (result
            ? "\n\nThe successful runs use the approved implementation and the fixed validation split."
            : "\n\nNo formal evaluation was run. The sequence-length assumption remains unresolved.");
        const saved = await saveWorkerRecords(
          worker,
          await head(worktree),
          reportText,
          result,
        );
        worker.report = saved.report;
        worker.final_commit = saved.commit;
      }
      store.mutate(researchId, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
    } else {
      worker.session = recordWorkerActivity(session, worker);
      store.mutate(researchId, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
      conversations.push(workerConversation(session, worker));
    }
    workers.push(worker);
  }
  return { researchId, conversations, dashboard: config.effective.dashboard };
}

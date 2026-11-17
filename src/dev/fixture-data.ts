import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeConfig } from "../config/index.js";
import { reference } from "../pi/session-records.js";
import type {
  Research,
  TaskLimits,
  Worker,
  WorkerStatus,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { hash, id } from "../util.js";
import { addFixtureRuns } from "./fixture-runs.js";
import {
  finishWorkerSession,
  seedFixtureReview,
  seedResearcherSession,
  seedWorkerSession,
  workerConversation,
} from "./fixture-sessions.js";
import { researchFixtureDocuments } from "./fixture-spec.js";

/** Write one scenario in the order its records become visible in history. */
export async function seedFixtureData(store: Store, directory: string) {
  const researchId = id();
  const limits: TaskLimits = {
    max_concurrent_workers: 4,
    max_proposals: 30,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const started = Date.now() - 3600000;
  const config = mergeConfig();
  const baseCommit = "a".repeat(40);
  const research: Research = {
    research_id: researchId,
    directory,
    ...researchFixtureDocuments({
      path: join(directory, "research.md"),
      raw: "# Disposable research fixture",
      hash: "demo",
      comparison_hash: "demo",
      repo: directory,
      base_branch: "evo-baseline-aaaaaaa",
      title: "Model architecture search (demo)",

      primary: [
        {
          key: "accuracy",
          direction: "max",
          description: "Validation accuracy",
        },
        {
          key: "latency_ms",
          direction: "min",
          description: "Inference latency",
        },
        { key: "memory_mb", direction: "min", description: "Peak memory" },
      ],
      auxiliary: [{ key: "notes", description: "Observed behavior" }],
      limits,
    }),
    baseline: {
      commit: baseCommit,
      directory: join(directory, "evo-baseline-aaaaaaa"),
      result: {
        selected_runs: [1],
        primary: { accuracy: 0.7, latency_ms: 50, memory_mb: 500 },
        auxiliary: { notes: ["Prepared baseline"] },
      },
    },
    config,
    status: "running",
    pause_reason: null,
    created_at: started,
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
  store.createResearch(research);
  const conversations = [seedResearcherSession(store, research)];
  const statuses: WorkerStatus[] = [
    ...Array.from({ length: 14 }, () => "completed" as const),
    "failed",
    "running",
    "reviewing",
    "evaluating",
  ];
  const workers: Worker[] = [];
  for (const [i, status] of statuses.entries()) {
    const workerId = id();
    const parent = i > 2 ? workers[Math.floor((i - 1) / 2)] : undefined;
    const worktree = join(directory, workerId);
    const experiment = join(worktree, "evo-" + workerId);
    const createdAt = started + i * 120_000;
    const finished = status === "completed" || status === "failed";
    const evaluates = finished || status === "evaluating";
    const description = [
      "Reduce attention heads",
      "Adjust residual width",
      "Share embedding weights",
      "Tune normalization",
    ][i % 4];
    const worker: Worker = {
      worker_id: workerId,
      research_id: researchId,
      parent_worker_id: parent?.worker_id ?? null,
      parent_commit: parent?.final_commit ?? baseCommit,
      status: evaluates ? "reviewing" : status,
      description: description!,
      assignment: {
        file_path: join(experiment, "assignment.md"),
        content: "# Proposal\n\n" + description,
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
    const session = seedWorkerSession(directory, worker);
    worker.session = reference(session);
    store.mutate(researchId, "worker_changed", (m) => {
      m.research.worker_launches++;
      store.saveWorker(m, worker);
    });
    const measurements = finished
      ? {
          selected_runs: i === 0 ? [2, 3] : [1],
          primary: {
            accuracy: 0.76 + i * 0.008,
            latency_ms: 28 - i * 0.65 + (i % 4) * 2,
            memory_mb: 900 - i * 12 + (i % 3) * 90,
          },
          auxiliary: {
            notes: (i === 0 ? [2, 3] : [1]).map(() =>
              i % 2
                ? "Stable evaluation"
                : ["Longer warmup", "No numerical errors"],
            ),
          },
        }
      : null;
    const codeCommit = hash(workerId + ":code").slice(0, 40);
    if (evaluates) {
      if (i === 0)
        seedFixtureReview(store, worker, {
          directory,
          codeCommit: hash(workerId + ":initial-code").slice(0, 40),
          decision: "changes_requested",
          feedback:
            "Keep the baseline validation split in the evaluation script.",
          createdAt: createdAt + 1_000,
        });
      seedFixtureReview(store, worker, {
        directory,
        codeCommit,
        decision: "approved",
        feedback: "The implementation keeps the evaluation split fixed.",
        createdAt: createdAt + 4_000,
      });
      worker.status = "evaluating";
      store.mutate(researchId, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
      await addFixtureRuns(store, worker, codeCommit, measurements);
    } else if (status === "reviewing") {
      const review = seedFixtureReview(store, worker, {
        directory,
        codeCommit,
        decision: null,
        feedback:
          "I am checking the implementation and evaluation entry point.",
        createdAt: createdAt + 4_000,
      });
      if (review) conversations.push(review);
    }
    if (finished) {
      worker.status = status;
      worker.session = finishWorkerSession(session, status);
      worker.finished_at = createdAt + 95_000;
      if (status === "completed") {
        worker.final_commit = hash(workerId).slice(0, 40);
        worker.result = measurements;
      } else {
        worker.last_error = {
          source: "worker",
          operation: "run",
          occurred_at: new Date(worker.finished_at).toISOString(),
          message: "Worker exited before reporting the result.",
        };
      }
      store.mutate(researchId, "worker_changed", (m) =>
        store.saveWorker(m, worker),
      );
    } else {
      conversations.push(workerConversation(session, worker));
    }
    workers.push(worker);
  }
  return { researchId, conversations, dashboard: config.effective.dashboard };
}

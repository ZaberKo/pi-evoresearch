import { researchSpecFixture } from "./fixture-spec.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { startServer } from "../server/index.js";
import { mergeConfig } from "../config/index.js";
import { id, hash } from "../util.js";
import type { Research, Worker, TaskLimits } from "../protocol/index.js";
export async function startFixture(options: { devOrigins: string[] }) {
  // A disposable UI fixture. It never creates an Agent, worktree or model request.
  const directory = await mkdtemp(join(tmpdir(), "evoresearch-demo-"));
  const store = new Store(join(directory, "state.sqlite"));
  const researchId = id();
  const limits: TaskLimits = {
    max_workers: 4,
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
    task: {
      spec: researchSpecFixture(
        { accuracy: "max", latency_ms: "min", memory_mb: "min" },
        ["notes"],
      ),
      path: join(directory, "research.md"),
      raw: "# Disposable dashboard fixture",
      hash: "demo",
      comparison_hash: "demo",
      repo: directory,
      base_branch: "evo-baseline-aaaaaaa",
      title: "Demo · model architecture search",
      goal: "Compare accuracy, latency and memory on a fixed evaluation.",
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
    },
    baseline: {
      branch: "evo-baseline-aaaaaaa",
      commit: baseCommit,
      directory: "evo-baseline-aaaaaaa",
      report_path: join(directory, "evo-baseline-aaaaaaa/report.md"),
      metrics: {
        primary: { accuracy: 0.7, latency_ms: 50, memory_mb: 500 },
        auxiliary: { notes: "Prepared baseline" },
      },
      selected_runs: [1],
    },
    config,
    status: "running",
    pause_reason: null,
    created_at: started,
    state_seq: 1,
    accepted_proposals: 0,
    researcher_epoch: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    address: null,
    instance_id: id(),
    owner_pid: null,
    owner_start: null,
    last_error: null,
  };
  store.createResearch(research);
  const workers: Worker[] = [];
  for (let i = 0; i < 18; i++) {
    const workerId = id();
    const parent = i > 2 ? workers[Math.floor((i - 1) / 2)] : undefined;
    const assignment =
      "# " +
      [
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
      status:
        i < 15
          ? "completed"
          : i === 15
            ? "running"
            : i === 16
              ? "reviewing"
              : "evaluating",
      assignment,
      assignment_title: assignment.slice(2),
      assignment_hash: hash(assignment),
      worktree: join(directory, workerId),
      branch: "demo/" + workerId,
      record_directory: "evo-" + workerId,
      created_at: started + i * 120000,
      completed_at: i < 15 ? started + i * 120000 + 95000 : null,
      completed_seq: null,
      final_commit: i < 15 ? hash(workerId).slice(0, 40) : null,
      candidate_commit: null,
      code_hash: null,
      report_path: null,
      metrics:
        i < 15
          ? {
              primary: {
                accuracy: 0.76 + i * 0.008,
                latency_ms: 28 - i * 0.65 + (i % 4) * 2,
                memory_mb: 900 - i * 12 + (i % 3) * 90,
              },
              auxiliary: {
                notes:
                  i % 2
                    ? "Stable evaluation"
                    : ["Longer warmup", "No numerical errors"],
              },
            }
          : null,
      session: null,
      source: {
        session: null,
        state_seq: 1,
        assignment_hash: hash(assignment),
        config: config.effective,
      },
      error: null,
      runner_token: "fixture-only",
    };
    store.mutate(researchId, "worker_changed", (m) => {
      m.research.accepted_proposals++;
      if (worker.completed_at) worker.completed_seq = m.research.state_seq + 1;
      store.saveWorker(m, worker);
      return {};
    });
    workers.push(worker);
  }
  const server = await startServer(
    store,
    new ResearchService(store, researchId),
    {
      port: 0,
      webDirectory: fileURLToPath(new URL("../../dist/web/", import.meta.url)),
      get devOrigin() {
        return options.devOrigins;
      },
    },
  );
  store.mutate(researchId, "demo_ready", (m) => {
    m.research.address = server.address;
    return {};
  });
  const token = store.issueToken(researchId, "admin");
  return {
    address: server.address,
    token,
    async close() {
      server.server.closeAllConnections();
      await server.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

import { addFixtureRuns } from "./fixture-runs.js";
import { resolve } from "node:path";
import { researchFixtureDocuments } from "./fixture-spec.js";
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
  store.createResearch(research);
  const workers: Worker[] = [];
  for (let i = 0; i < 18; i++) {
    const workerId = id();
    const parent = i > 2 ? workers[Math.floor((i - 1) / 2)] : undefined;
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
      status:
        i < 15
          ? "completed"
          : i === 15
            ? "running"
            : i === 16
              ? "reviewing"
              : "evaluating",
      description: description!,
      assignment: {
        file_path: resolve(
          resolve(join(directory, workerId), "evo-" + workerId),
          "assignment.md",
        ),
        content: "# Proposal\n\n" + description,
      },
      worktree_path: join(directory, workerId),
      branch: "demo/" + workerId,
      experiment_path: resolve(join(directory, workerId), "evo-" + workerId),
      created_at: started + i * 120000,
      finished_at: i < 15 ? started + i * 120000 + 95000 : null,

      final_commit: i < 15 ? hash(workerId).slice(0, 40) : null,
      candidate_commit: null,
      report: null,
      result:
        i < 15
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
          : null,
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
    };
    store.mutate(researchId, "worker_changed", (m) => {
      m.research.worker_launches++;
      store.saveWorker(m, worker);
      return {};
    });
    await addFixtureRuns(store, worker, i === 0);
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
    m.research.supervisor_url = server.address;
    return {};
  });
  const token = server.browserToken!;
  return {
    address: server.address,
    token,
    async close() {
      await server.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

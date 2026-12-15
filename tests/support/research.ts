import { workerPaths } from "../../src/worker-paths.js";
import { join } from "node:path";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { baselineFixture } from "./baseline.js";

export function researchFixture(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
  config: Research["config"] = mergeConfig({ dashboard: { port: 0 } }),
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
    config,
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

export function workerFixture(
  s: Research,
  workerId = "mnopqrstuvwx",
  assignment = "# Proposal",
): Worker {
  const paths = workerPaths(s.directory, workerId);
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: { file_path: paths.assignment, content: assignment },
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
}

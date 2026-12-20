import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  Evaluation,
  ExperimentResult,
  Worker,
} from "../protocol/index.js";
import { head } from "../git.js";
import { archiveRunOutputs } from "../evaluation/run-archive.js";
import { experimentRelativePath, runPaths } from "../worker-paths.js";
import { finishWorkerRun, startWorkerRun } from "./fixture-sessions.js";
import type {
  FixtureInterval,
  RecordFixtureEvent,
} from "./fixture-timeline.js";

/** Separate run evidence served through the ordinary artifact API. */
export async function addFixtureRuns(
  worker: Worker,
  options: {
    codeCommit: string;
    session: SessionManager;
    measurements: ExperimentResult | null;
    timings: readonly FixtureInterval[];
    firstRunError?: string;
    record: RecordFixtureEvent;
  },
) {
  const { codeCommit, session, measurements, timings, firstRunError, record } =
    options;
  const multiple = measurements?.selected_runs.length === 2;
  const runs: Evaluation[] = [];
  for (const [index, { start, end }] of timings.entries()) {
    const number = index + 1;
    const { output_directory: output, log_path: path } = runPaths(
      worker.experiment_path,
      number,
    );
    const error = number === 1 ? firstRunError : undefined;
    const log =
      `Worker ${worker.worker_id} · run-${number}\n` +
      (error
        ? `Evaluation failed. ${error}\n`
        : end === null
          ? "Evaluation in progress…\n"
          : `Evaluation completed in ${((end - start) / 1000).toFixed(1)}s.\n`);
    const launchHead = await head(worker.worktree_path);
    const repeatOffset = multiple ? (number === 2 ? -1 : 1) : 0;
    const metrics =
      !error && measurements
        ? {
            primary: {
              ...measurements.primary,
              accuracy: measurements.primary.accuracy! + repeatOffset * 0.001,
              latency_ms: measurements.primary.latency_ms! + repeatOffset * 0.4,
            },
            auxiliary: Object.fromEntries(
              Object.entries(measurements.auxiliary).map(([key, value]) => [
                key,
                Array.isArray(value)
                  ? (value[measurements.selected_runs.indexOf(number)] ?? null)
                  : value,
              ]),
            ),
          }
        : null;
    const evaluation: Evaluation = {
      evaluation_id: `${worker.worker_id}-${number}`,
      research_id: worker.research_id,
      worker_id: worker.worker_id,
      run_number: number,
      output_directory: output,
      output_commit: null,
      archive_error: null,
      code_commit: codeCommit,
      command: `uv run evaluate.py --output ${experimentRelativePath(worker)}/run-${number}`,
      status: "starting",
      created_at: start,
      finished_at: null,
      pid: null,
      process_start_identity: null,
      exit_code: null,
      metrics: null,
      log_path: path,

      error: null,
    };
    worker.status = "evaluating";
    const call = startWorkerRun(session, worker, evaluation);
    record({ at: start, type: "evaluation_started", worker, evaluation });
    evaluation.status = "running";
    record({ at: start + 1200, type: "evaluation_process", evaluation });
    await mkdir(output, { recursive: true });
    await writeFile(path, log);
    if (end !== null) {
      evaluation.metrics = metrics;
      evaluation.status = error ? "failed" : "succeeded";
      evaluation.finished_at = end;
      evaluation.exit_code = error ? 1 : 0;
      evaluation.error = error ?? null;
    }
    if (evaluation.metrics)
      await writeFile(
        join(output, "metrics.json"),
        JSON.stringify(evaluation.metrics, null, 2),
      );
    if (end !== null) {
      const archive = await archiveRunOutputs(worker, evaluation, launchHead);
      evaluation.output_commit = archive?.commit ?? null;
      worker.status = "running";
      finishWorkerRun(session, worker, call, evaluation);
      record({ at: end, type: "evaluation_finished", worker, evaluation });
    }
    runs.push(evaluation);
  }
  return runs;
}

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Evaluation,
  ExperimentResult,
  Worker,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { head } from "../git.js";
import { archiveRunOutputs } from "../evaluation/run-archive.js";

/** Separate run evidence served through the ordinary artifact API. */
export async function addFixtureRuns(
  store: Store,
  worker: Worker,
  codeCommit: string,
  measurements: ExperimentResult | null,
) {
  const multiple = measurements?.selected_runs.length === 2;
  const count = multiple ? 3 : 1;
  const running = measurements === null;
  const runs: Evaluation[] = [];
  let createdAt = worker.created_at + 15_000;
  for (let number = 1; number <= count; number++) {
    const output = join(worker.experiment_path, `run-${number}`);
    const failed = multiple && number === 1;
    const elapsed = failed ? 10_000 : 30_000;
    const log =
      `Worker ${worker.worker_id} · run-${number}\n` +
      (failed
        ? "Evaluation failed: checkpoint could not be loaded.\n"
        : running
          ? "Evaluation in progress…\n"
          : `Evaluation completed in ${elapsed / 1000}s.\n`);
    const launchHead = await head(worker.worktree_path);
    const path = join(output, "execution.log");
    const repeatOffset = multiple ? (number === 2 ? -1 : 1) : 0;
    const metrics =
      !failed && measurements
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
      command: `uv run evaluate.py --output evo-${worker.worker_id}/run-${number}`,
      status: "starting",
      created_at: createdAt,
      finished_at: null,
      pid: null,
      process_start_identity: null,
      exit_code: null,
      metrics: null,
      log_path: path,

      error: null,
    };
    store.mutate(worker.research_id, "evaluation_started", (m) => {
      worker.status = "evaluating";
      store.saveWorker(m, worker);
      store.saveEvaluation(m, evaluation);
    });
    evaluation.status = "running";
    store.mutate(worker.research_id, "evaluation_process", (m) =>
      store.saveEvaluation(m, evaluation),
    );
    await mkdir(output, { recursive: true });
    await writeFile(path, log);
    if (!running) {
      evaluation.metrics = metrics;
      evaluation.status = failed ? "failed" : "succeeded";
      evaluation.finished_at = createdAt + elapsed;
      evaluation.exit_code = failed ? 1 : 0;
      evaluation.error = failed ? "Checkpoint could not be loaded." : null;
    }
    if (evaluation.metrics)
      await writeFile(
        join(output, "metrics.json"),
        JSON.stringify(evaluation.metrics, null, 2),
      );
    if (!running)
      evaluation.output_commit = await archiveRunOutputs(
        worker,
        evaluation,
        launchHead,
      );
    if (!running)
      store.mutate(worker.research_id, "evaluation_finished", (m) => {
        worker.status = "running";
        store.saveWorker(m, worker);
        store.saveEvaluation(m, evaluation);
      });
    runs.push(evaluation);
    createdAt += elapsed;
  }
  return runs;
}

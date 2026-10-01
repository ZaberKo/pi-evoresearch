import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Evaluation, Worker } from "../protocol/index.js";
import type { Store } from "../store/index.js";

/** Real per-run files and watermarks, served through the ordinary artifact API. */
export async function addFixtureRuns(
  store: Store,
  worker: Worker,
  multiple: boolean,
) {
  if (!worker.result && worker.status !== "evaluating") return;
  const count = multiple ? 3 : 1;
  let createdAt = worker.created_at + 15_000;
  for (let number = 1; number <= count; number++) {
    const output = join(worker.experiment_path, `run-${number}`);
    const failed = multiple && number === 1;
    const running = worker.status === "evaluating";
    const elapsed = failed ? 10_000 : 30_000;
    const log =
      `Worker ${worker.worker_id} · run-${number}\n` +
      (failed
        ? "Evaluation failed: checkpoint could not be loaded.\n"
        : running
          ? "Evaluation in progress…\n"
          : `Evaluation completed in ${elapsed / 1000}s.\n`);
    await mkdir(output, { recursive: true });
    const path = join(output, "execution.log");
    await writeFile(path, log);
    const evaluation: Evaluation = {
      evaluation_id: `${worker.worker_id}-${number}`,
      research_id: worker.research_id,
      worker_id: worker.worker_id,
      run_number: number,
      output_directory: output,
      candidate_commit:
        worker.candidate_commit ?? worker.final_commit ?? worker.parent_commit,
      command: `uv run evaluate.py --output evo-${worker.worker_id}/run-${number}`,
      status: running ? "running" : failed ? "failed" : "succeeded",
      created_at: createdAt,
      ended_at: running ? null : createdAt + elapsed,
      pid: null,
      process_start: null,
      exit_code: running ? null : failed ? 1 : 0,
      metrics:
        !failed && !running && worker.result
          ? {
              primary: worker.result.primary,
              auxiliary: worker.result.auxiliary,
            }
          : null,
      log_path: path,
      error: failed ? "Checkpoint could not be loaded." : null,
    };
    store.mutate(worker.research_id, "evaluation_changed", (m) => {
      store.saveEvaluation(m, evaluation);
      store.recordExecutionLogBoundary(
        worker.research_id,
        evaluation.evaluation_id,
        m.research.state_version + 1,
        path,
        Buffer.byteLength(log),
      );
    });
    createdAt += elapsed;
  }
}

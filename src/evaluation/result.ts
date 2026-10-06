import { experimentRelativePath, runEvidencePaths } from "../worker-paths.js";
import { researchTask } from "../task/index.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  Evaluation,
  Metrics,
  Research,
  Worker,
  TaskSpec,
} from "../protocol/index.js";
import { git, onlyEvidenceChanges, readAt, safePath } from "../git.js";
import { fail } from "../util.js";
import { validateMeasurement } from "../task/spec.js";
import {
  readMetrics,
  parseMeasurementJson,
  validateMetrics,
  validateMetricValues,
} from "./metrics.js";

export interface WorkerResult extends Metrics {
  selected_runs: number[];
}

/** Fixed policy for every Worker: all successful runs of the final implementation,
 * arithmetic mean for primary values and numeric auxiliary observations.
 * Normalize before summation to avoid overflow; compensate for cancellation.
 */
export function mean(values: number[]): number {
  const scale = values.reduce(
    (largest, value) => Math.max(largest, Math.abs(value)),
    0,
  );
  if (scale === 0) return 0;
  let sum = 0,
    correction = 0;
  for (const value of values) {
    const normalized = value / scale,
      next = sum + normalized;
    correction +=
      Math.abs(sum) >= Math.abs(normalized)
        ? sum - next + normalized
        : normalized - next + sum;
    sum = next;
  }
  return Math.max(-1, Math.min(1, (sum + correction) / values.length)) * scale;
}
function matches(actual: number, expected: number): boolean {
  return (
    Number.isFinite(expected) &&
    Math.abs(actual - expected) <=
      Math.max(Math.abs(expected), Math.abs(actual), Number.MIN_VALUE) * 1e-12
  );
}

export async function buildWorkerResult(
  research: Research,
  worker: Worker,
  candidate: { commit: string },
  evaluations: Evaluation[],
): Promise<WorkerResult> {
  if (
    evaluations.some((e) =>
      ["starting", "running", "unknown"].includes(e.status),
    )
  )
    fail("Finish or resolve all executions before completing this Worker");

  const runs = [...evaluations].sort((a, b) => a.run_number - b.run_number);
  // The last attempted version is authoritative, even if its run failed.
  const measuredCommit = runs.at(-1)?.candidate_commit;
  const boundary = runs.findLastIndex(
    (e) => e.candidate_commit !== measuredCommit,
  );
  const eligible =
    measuredCommit &&
    (await onlyEvidenceChanges(
      worker,
      measuredCommit,
      candidate.commit,
      runEvidencePaths(
        worker,
        runs.filter((run) => run.candidate_commit === measuredCommit),
      ),
    ))
      ? runs
          .slice(boundary + 1)
          .filter(
            (e) =>
              e.candidate_commit === measuredCommit &&
              e.status === "succeeded" &&
              e.metrics &&
              e.exit_code === 0 &&
              !e.error,
          )
      : [];
  if (!eligible.length)
    fail(
      "No successful runs of the final implementation on the current branch history. Run the final code with background_bash({command, evaluation: true}); after success commit the run evidence without rewriting the measured implementation commit.",
    );
  for (const e of eligible) {
    const actual = readMetrics(
      await readFile(
        await safePath(
          worker.worktree_path,
          join(e.output_directory, "metrics.json"),
        ),
        "utf8",
      ),
      { task: researchTask(research) },
    );
    if (!isDeepStrictEqual(actual, e.metrics))
      fail(
        "Metrics changed after execution: run-" +
          e.run_number +
          "/metrics.json. Restore the original measured file, or run the final code again; do not edit measurements to match result.json.",
      );
    const recordPath =
      experimentRelativePath(worker) + "/run-" + e.run_number + "/metrics.json";
    let committed: string;
    try {
      committed = await readAt(
        worker.worktree_path,
        candidate.commit,
        recordPath,
      );
    } catch {
      fail(
        "Commit " +
          recordPath +
          " before complete_worker(). The final commit must preserve every selected run's original measured evidence.",
      );
    }
    if (
      !isDeepStrictEqual(
        readMetrics(committed, { task: researchTask(research) }),
        e.metrics,
      )
    )
      fail(
        "Committed " +
          recordPath +
          " differs from its recorded measurement. Restore the original metrics, commit the file, then retry complete_worker().",
      );
  }
  const result = aggregateResult(
    researchTask(research),
    eligible.map((e) => ({ number: e.run_number, metrics: e.metrics! })),
  );
  await validateCommittedRunLogs(worker, candidate.commit, runs);
  return result;
}

/** Keep recorded log evidence when closing with results or abandoning a direction. */
export async function validateCommittedRunLogs(
  worker: Worker,
  commit: string,
  runs: Evaluation[],
): Promise<void> {
  // Logs are framework-owned evidence, including successful older versions.
  // Inspect Git object types without loading potentially huge log contents or
  // comparing checkout bytes with LFS pointers / line-ending conversions.
  const logDirectories = runEvidencePaths(
    worker,
    runs.filter((run) => run.status === "succeeded"),
  );
  for (const directory of logDirectories) {
    const path = directory + "/execution.log";
    let type = "";
    try {
      type = await git(worker.worktree_path, [
        "cat-file",
        "-t",
        commit + ":" + path,
      ]);
    } catch {
      // The actionable error below also covers a missing committed file.
    }
    if (type.trim() !== "blob")
      fail(
        "Commit " +
          path +
          " before complete_worker(). Preserve the runtime's execution.log for every successful run, including earlier versions; restore the original log instead of replacing it with a placeholder.",
      );
  }
}

export function parseResult(raw: string, task: TaskSpec): WorkerResult {
  let data: WorkerResult;
  try {
    data = parseMeasurementJson(raw) as WorkerResult;
  } catch {
    fail(
      "result.json must be complete JSON. Fix its JSON syntax and save it before retrying.",
    );
  }
  validateMeasurement(data, task, "result");
  if (
    !data ||
    Object.keys(data).sort().join(",") !== "auxiliary,primary,selected_runs"
  )
    fail("result.json must contain primary, auxiliary and selected_runs");
  const metrics = validateMetricValues(
    { primary: data.primary, auxiliary: data.auxiliary },
    { task },
  );
  if (
    !Array.isArray(data.selected_runs) ||
    data.selected_runs.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    fail("selected_runs must list positive run numbers in ascending order");
  return { ...metrics, selected_runs: data.selected_runs };
}

export interface MeasuredRun {
  number: number;
  metrics: Metrics;
}

/** Build the canonical result from measurements, never from an Agent's summary.
 * Lists preserve each original value in selected_runs order; missing slots are null.
 * A nested object/array is a single observation, not a tree of numeric objectives.
 */
export function aggregateResult(
  task: TaskSpec,
  runs: MeasuredRun[],
): WorkerResult {
  if (!runs.length) fail("No successful runs to aggregate");
  const selected_runs = runs.map((run) => run.number);
  if (
    selected_runs.some(
      (number, index) =>
        !Number.isSafeInteger(number) ||
        number < 1 ||
        (index > 0 && number <= selected_runs[index - 1]!),
    )
  )
    fail(
      "Selected runs must be positive run numbers in ascending order without duplicates",
    );
  for (const run of runs) validateMetrics(run.metrics, { task });
  const primary = Object.fromEntries(
    task.primary.map(({ key }) => [
      key,
      mean(runs.map((run) => run.metrics.primary[key]!)),
    ]),
  );
  // The parsed spec assigns directions only to declared scalar numeric fields.
  const auxiliary = Object.fromEntries(
    task.auxiliary.map(({ key, direction }) => {
      const values = runs.map((run) => run.metrics.auxiliary[key] ?? null);
      return [
        key,
        direction !== undefined
          ? mean(values as number[])
          : structuredClone(values),
      ];
    }),
  );
  const result = { primary, auxiliary, selected_runs };
  validateMeasurement(result, task, "result");
  return result;
}

/** Preparation commits its baseline before the runtime exists. Verify that file
 * with the same deterministic builder; only numeric round-off is tolerated.
 */
export function validateBaselineResult(
  data: WorkerResult,
  task: TaskSpec,
  runs: MeasuredRun[],
): WorkerResult {
  const result = aggregateResult(task, runs);
  if (!isDeepStrictEqual(data.selected_runs, result.selected_runs))
    fail("result.json selected_runs does not match the measured runs");
  for (const group of ["primary", "auxiliary"] as const) {
    for (const [key, expected] of Object.entries(result[group])) {
      const actual = data[group][key];
      if (typeof expected === "number") {
        if (typeof actual !== "number" || !matches(actual, expected))
          fail(
            `result.json ${group}.${key} must equal the mean ${expected}; received ${JSON.stringify(actual)}`,
          );
      } else if (!isDeepStrictEqual(actual, expected)) {
        fail(
          `result.json ${group}.${key} must preserve the original values in selected_runs order: ${JSON.stringify(expected)}`,
        );
      }
    }
  }
  return result;
}

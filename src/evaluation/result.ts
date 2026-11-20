import { isDeepStrictEqual } from "node:util";
import type { Metrics, TaskSpec } from "../protocol/index.js";
import { fail } from "../util.js";
import { validateMeasurement } from "../task/spec.js";
import {
  parseMeasurementJson,
  validateMetrics,
  validateMetricValues,
} from "./metrics.js";

export interface WorkerResult extends Metrics {
  selected_runs: number[];
}

/** Fixed policy for every Worker: all successful runs of the final implementation,
 * arithmetic mean for primary values and numeric auxiliary observations.
 * Compensate for cancellation and scale down only if the sum overflows.
 */
export function mean(values: number[]): number {
  if (!values.length) return 0;
  const compensatedSum = (scale: number) => {
    let sum = 0,
      correction = 0;
    for (const value of values) {
      const term = value / scale;
      const next = sum + term;
      correction +=
        Math.abs(sum) >= Math.abs(term) ? sum - next + term : term - next + sum;
      sum = next;
    }
    return sum + correction;
  };
  const sum = compensatedSum(1);
  const scale = 2 ** (Math.ceil(Math.log2(values.length)) + 1);
  const average = Number.isFinite(sum)
    ? sum / values.length
    : compensatedSum(scale) / (values.length / scale);
  // Normalize signed zero for JSON and clamp rounding at the finite extremes.
  return Math.max(
    -Number.MAX_VALUE,
    Math.min(Number.MAX_VALUE, average === 0 ? 0 : average),
  );
}
function matches(actual: number, expected: number): boolean {
  return (
    Number.isFinite(expected) &&
    Math.abs(actual - expected) <=
      Math.max(Math.abs(expected), Math.abs(actual), Number.MIN_VALUE) * 1e-12
  );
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

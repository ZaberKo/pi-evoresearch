import { experimentRelativePath } from "../worker-paths.js";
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
import { git, readAt, safePath } from "../git.js";
import { fail } from "../util.js";
import { validateMeasurement } from "../task/spec.js";
import { readMetrics, validateMetricValues } from "./metrics.js";

export interface WorkerResult extends Metrics {
  selected_runs: number[];
}

/** Fixed policy for every Worker: all successful runs of the final implementation,
 * arithmetic mean for primary values and complete numeric auxiliary observations.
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

export async function validateResult(
  raw: string,
  research: Research,
  worker: Worker,
  candidate: { commit: string; code_hash: string },
  evaluations: Evaluation[],
): Promise<WorkerResult> {
  const data = parseResult(raw, researchTask(research));
  if (
    evaluations.some((e) =>
      ["starting", "running", "unknown"].includes(e.status),
    )
  )
    fail("Finish or resolve all executions before completing this Worker");

  const runs = [...evaluations].sort((a, b) => a.run_number - b.run_number);
  // Even reverting to an earlier hash must not resurrect measurements from before
  // a different implementation was run. Git also catches intervening
  // committed edits when no experiment was run on them.
  const boundary = runs.findLastIndex(
    (e) => e.code_hash !== candidate.code_hash,
  );
  const eligible: Evaluation[] = [];
  const revisions = new Map<string, boolean>();
  for (const e of runs.slice(boundary + 1)) {
    if (e.status !== "succeeded" || !e.metrics || e.exit_code !== 0 || e.error)
      continue;
    let unchanged = revisions.get(e.candidate_commit);
    if (unchanged === undefined) {
      try {
        await git(worker.worktree_path, [
          "merge-base",
          "--is-ancestor",
          e.candidate_commit,
          candidate.commit,
        ]);
      } catch (error) {
        // A rewritten/discarded revision cannot supply final-branch evidence,
        // but must not prevent later successful runs from being accepted.
        if ((error as { code?: unknown }).code !== 1) throw error;
        revisions.set(e.candidate_commit, false);
        continue;
      }
      unchanged = !(
        await git(worker.worktree_path, [
          "log",
          "--format=%H",
          e.candidate_commit + ".." + candidate.commit,
          "--",
          ".",
          ":(exclude)" + experimentRelativePath(worker) + "/**",
        ])
      ).trim();
      revisions.set(e.candidate_commit, unchanged);
    }
    if (unchanged) eligible.push(e);
  }
  if (!eligible.length)
    fail(
      "No successful runs of the final implementation on the current branch history. Run the final code with background_bash({command, evaluation: true}); after success regenerate result.json and add an evidence commit without rewriting the measured implementation commit.",
    );
  const expectedRuns = eligible.map((e) => e.run_number);
  if (!isDeepStrictEqual(data.selected_runs, expectedRuns))
    fail(
      "selected_runs must include every successful run of the final implementation, and no failed or older runs: " +
        expectedRuns.join(", ") +
        "; received " +
        JSON.stringify(data.selected_runs) +
        ". Rebuild selected_runs from the final implementation and retry.",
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
          " before complete_worker(). The final commit must preserve every selected run's measured evidence, not only result.json.",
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
  return aggregateResult(
    data,
    researchTask(research),
    eligible.map((e) => ({ number: e.run_number, metrics: e.metrics! })),
  );
}

export function parseResult(raw: string, task: TaskSpec): WorkerResult {
  let data: WorkerResult;
  try {
    data = JSON.parse(raw);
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

/** Same aggregation for baseline files and Worker executions; evidence checks stay with each caller. */
export function aggregateResult(
  data: WorkerResult,
  task: TaskSpec,
  runs: { number: number; metrics: Metrics }[],
): WorkerResult {
  if (!runs.length)
    fail(
      "result.json selected_runs is empty. Run the final implementation successfully before completing.",
    );
  const expectedRuns = runs.map((r) => r.number);
  if (!isDeepStrictEqual(data.selected_runs, expectedRuns))
    fail(
      "result.json selected_runs: received " +
        JSON.stringify(data.selected_runs) +
        "; expected " +
        JSON.stringify(expectedRuns) +
        ". Include all eligible runs in ascending order.",
    );
  const metrics = validateMetricValues(
    { primary: data.primary, auxiliary: data.auxiliary },
    { task },
  );
  for (const objective of task.primary) {
    const expected = mean(runs.map((e) => e.metrics.primary[objective.key]!));
    if (!matches(metrics.primary[objective.key]!, expected))
      fail(
        "result.json primary." +
          objective.key +
          " must equal the mean " +
          expected +
          "; received " +
          metrics.primary[objective.key] +
          ". Recompute from runs " +
          expectedRuns.join(", ") +
          ".",
      );
    // Rankings use the same recomputed value, not different accepted roundings
    // supplied by different Workers. The committed file remains the evidence.
    metrics.primary[objective.key] = expected;
  }
  if (
    runs.length === 1 &&
    !isDeepStrictEqual(metrics.auxiliary, runs[0]!.metrics.auxiliary)
  )
    fail(
      "result.json auxiliary must copy the single selected run unchanged; interpretation does not belong in result.json.",
    );
  for (const observation of task.auxiliary) {
    const values = runs.map((e) => e.metrics.auxiliary[observation.key]);
    const numeric = values.every((v) => typeof v === "number");
    const actual = metrics.auxiliary[observation.key];
    if (
      numeric &&
      (typeof actual !== "number" || !matches(actual, mean(values as number[])))
    )
      fail(
        "result.json auxiliary." +
          observation.key +
          " must equal the numeric mean " +
          mean(values as number[]) +
          "; received " +
          JSON.stringify(actual) +
          ". Recompute from the selected metrics.json files.",
      );
    if (!numeric && typeof actual === "number")
      fail(
        "Cannot report a numeric mean for incomplete or nonnumeric observation: " +
          observation.key,
      );
    if (numeric) metrics.auxiliary[observation.key] = mean(values as number[]);
  }
  const result = { ...metrics, selected_runs: expectedRuns };
  // Accepted file rounding must not hide a schema violation in the exact values
  // that are persisted and used for ranking.
  validateMeasurement(result, task, "result");
  return result;
}

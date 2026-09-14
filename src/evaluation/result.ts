import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  Evaluation,
  Metrics,
  Research,
  Worker,
} from "../protocol/index.js";
import { git, safePath } from "../git.js";
import { fail } from "../util.js";
import { readMetrics, validateMetrics } from "./metrics.js";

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
  let data: WorkerResult;
  try {
    data = JSON.parse(raw);
  } catch {
    fail("result.json must be complete JSON");
  }
  if (
    !data ||
    Object.keys(data).sort().join(",") !== "auxiliary,primary,selected_runs"
  )
    fail("result.json must contain primary, auxiliary and selected_runs");
  const metrics = validateMetrics(
    { primary: data.primary, auxiliary: data.auxiliary },
    research,
  );
  if (
    !Array.isArray(data.selected_runs) ||
    data.selected_runs.some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    fail("selected_runs must list positive run numbers in ascending order");
  if (
    evaluations.some((e) =>
      ["starting", "running", "unknown"].includes(e.status),
    )
  )
    fail("Finish or resolve all executions before completing this Worker");

  const runs = [...evaluations].sort((a, b) => a.run_number - b.run_number);
  // Even reverting to an earlier hash must not resurrect measurements from before
  // a different implementation was reviewed or run. Git also catches intervening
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
      await git(worker.worktree, [
        "merge-base",
        "--is-ancestor",
        e.candidate_commit,
        candidate.commit,
      ]);
      unchanged = !(
        await git(worker.worktree, [
          "log",
          "--format=%H",
          e.candidate_commit + ".." + candidate.commit,
          "--",
          ".",
          ":(exclude)" + worker.record_directory + "/**",
        ])
      ).trim();
      revisions.set(e.candidate_commit, unchanged);
    }
    if (unchanged) eligible.push(e);
  }
  if (!eligible.length) fail("No successful runs of the final implementation");
  const expectedRuns = eligible.map((e) => e.run_number);
  if (!isDeepStrictEqual(data.selected_runs, expectedRuns))
    fail(
      "selected_runs must include every successful run of the final implementation, and no failed or older runs: " +
        expectedRuns.join(", "),
    );
  for (const e of eligible) {
    const actual = readMetrics(
      await readFile(
        await safePath(
          worker.worktree,
          join(e.output_directory, "metrics.json"),
        ),
        "utf8",
      ),
      research,
    );
    if (!isDeepStrictEqual(actual, e.metrics))
      fail("Metrics changed after execution: run-" + e.run_number);
  }
  for (const objective of research.task.primary) {
    const expected = mean(
      eligible.map((e) => e.metrics!.primary[objective.key]!),
    );
    if (!matches(metrics.primary[objective.key]!, expected))
      fail(
        "result.json primary." +
          objective.key +
          " must equal the mean " +
          expected,
      );
    // Rankings use the same recomputed value, not different accepted roundings
    // supplied by different Workers. The committed file remains the evidence.
    metrics.primary[objective.key] = expected;
  }
  for (const observation of research.task.auxiliary) {
    const values = eligible.map((e) => e.metrics!.auxiliary[observation.key]);
    const numeric = values.every((v) => typeof v === "number");
    const actual = metrics.auxiliary[observation.key];
    if (
      numeric &&
      (typeof actual !== "number" || !matches(actual, mean(values as number[])))
    )
      fail(
        "result.json auxiliary." +
          observation.key +
          " must equal the numeric mean",
      );
    if (!numeric && typeof actual === "number")
      fail(
        "Cannot report a numeric mean for incomplete or nonnumeric observation: " +
          observation.key,
      );
    if (numeric) metrics.auxiliary[observation.key] = mean(values as number[]);
  }
  return { ...metrics, selected_runs: expectedRuns };
}

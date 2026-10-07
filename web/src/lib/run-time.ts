import type { Evaluation } from "@evo/protocol";

/** Admission through the execution completion report; excludes queue time and archival. */
export function runDuration(run: Evaluation): number | null {
  if (run.finished_at === null) return null;
  const elapsed = run.finished_at - run.created_at;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

export function totalRunTime(runs: readonly Evaluation[]) {
  let milliseconds = 0;
  let recorded = 0;
  for (const run of runs) {
    const elapsed = runDuration(run);
    if (elapsed !== null) {
      milliseconds += elapsed;
      recorded++;
    }
  }
  return { milliseconds, recorded, unrecorded: runs.length - recorded };
}

/** Runs and selected numbers must belong to the same Worker. */
export function runTimeTotals(
  runs: readonly Evaluation[],
  selectedNumbers: readonly number[],
) {
  const byNumber = new Map(runs.map((run) => [run.run_number, run]));
  const selected: Evaluation[] = [];
  let missing = 0;
  for (const number of new Set(selectedNumbers)) {
    const run = byNumber.get(number);
    if (run) selected.push(run);
    else missing++;
  }
  const selectedTime = totalRunTime(selected);
  return {
    selected: {
      ...selectedTime,
      unrecorded: selectedTime.unrecorded + missing,
    },
    all: totalRunTime(runs),
  };
}

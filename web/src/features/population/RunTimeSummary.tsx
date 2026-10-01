import type { Evaluation } from "@evo/protocol";
import { duration } from "@/lib/model";
import { runTimeTotals } from "@/lib/run-time";

export function RunTimeSummary({
  runs,
  selectedRuns,
}: {
  runs: Evaluation[];
  selectedRuns: number[];
}) {
  const totals = runTimeTotals(runs, selectedRuns);
  return (
    <section className="result-run-times" aria-label="Run time totals">
      <dl>
        {(
          [
            ["Result runs", totals.selected],
            ["All runs", totals.all],
          ] as const
        ).map(([label, total]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="run-time-count">
              {total.recorded + total.unrecorded} run
              {total.recorded + total.unrecorded === 1 ? "" : "s"}
            </dd>
            <dd className="run-time-value">
              {total.recorded ? duration(total.milliseconds) : "—"}
            </dd>
            {total.unrecorded > 0 && (
              <dd className="run-time-missing">
                {total.unrecorded} duration{total.unrecorded === 1 ? "" : "s"}{" "}
                unavailable
              </dd>
            )}
          </div>
        ))}
      </dl>
      <p className="muted">
        Cumulative run time, including failed runs. Runs without a recorded end
        time are excluded.
      </p>
    </section>
  );
}

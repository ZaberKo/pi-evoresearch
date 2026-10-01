import { expect, it } from "vitest";
import type { Evaluation } from "@evo/protocol";
import { runDuration, runTimeTotals } from "./run-time";
const run = (number: number, end: number | null, status = "succeeded") =>
  ({
    run_number: number,
    created_at: 1000,
    finished_at: end,
    status,
  }) as Evaluation;

it("includes failed runs in total time but only selected runs in result time", () => {
  const totals = runTimeTotals(
    [run(1, 11_000, "failed"), run(2, 31_000), run(3, 41_000)],
    [2, 3],
  );
  expect(totals.selected).toEqual({
    milliseconds: 70_000,
    recorded: 2,
    unrecorded: 0,
  });
  expect(totals.all).toEqual({
    milliseconds: 80_000,
    recorded: 3,
    unrecorded: 0,
  });
});
it("does not substitute present time for unfinished historical runs or invent missing durations", () => {
  const totals = runTimeTotals(
    [run(1, null, "running"), run(2, 1000), run(3, 500)],
    [1, 2, 4],
  );
  expect(totals.selected).toEqual({
    milliseconds: 0,
    recorded: 1,
    unrecorded: 2,
  });
  expect(totals.all).toEqual({ milliseconds: 0, recorded: 1, unrecorded: 2 });
  expect(runDuration(run(1, null))).toBeNull();
});

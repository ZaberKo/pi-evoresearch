import type { Baseline, Metrics } from "../../src/protocol/index.js";
import { join } from "node:path";

export function baselineFixture(
  repo: string,
  commit = "a".repeat(40),
  metrics: Metrics = { primary: { loss: 100 }, auxiliary: {} },
): Baseline {
  const branch = "evo-baseline-" + commit.slice(0, 7);
  return {
    commit,
    directory: join(repo, branch),
    report_path: join(repo, branch, "report.md"),
    result: { ...metrics, selected_runs: [1] },
  };
}

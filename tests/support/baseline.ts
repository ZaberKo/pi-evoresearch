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
    result: {
      primary: metrics.primary,
      auxiliary: Object.fromEntries(
        Object.entries(metrics.auxiliary).map(([key, value]) => [
          key,
          typeof value === "number" ? value : [value],
        ]),
      ),
      selected_runs: [1],
    },
  };
}

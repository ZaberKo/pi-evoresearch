import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Snapshot } from "../../src/protocol";
import { Results } from "./Charts";

describe("result chart rendering", () => {
  it("renders finite coordinates and labels for extreme accepted measurements", () => {
    const result = (value: number) => ({
      primary: { score: value, cost: value },
      auxiliary: { memory: value },
      selected_runs: [1],
    });
    const snapshot = {
      as_of_seq: 2,
      task: {
        primary: [
          { key: "score", direction: "max" },
          { key: "cost", direction: "min" },
        ],
        auxiliary: [{ key: "memory", direction: "min" }],
      },
      research: {
        created_at: 1,
        baseline: { result: result(-Number.MAX_VALUE) },
      },
      workers: [
        {
          worker_id: "measured",
          status: "completed",
          finished_at: 2,
          result: result(Number.MAX_VALUE),
        },
      ],
    } as unknown as Snapshot;
    const markup = renderToStaticMarkup(
      <Results snapshot={snapshot} onSelect={() => {}} />,
    );
    expect(markup).toContain("score measured results and historical best");
    expect(markup).toContain("Pareto frontier parallel coordinates");
    expect(markup).not.toMatch(/NaN|Infinity/);
  });
});

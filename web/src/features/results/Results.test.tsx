import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Snapshot } from "@evo/protocol";
import { Results } from "./Results";

describe("result chart rendering", () => {
  it.each([
    { count: 2, chart: "score versus cost" },
    { count: 3, chart: "Pareto frontier parallel coordinates" },
  ])(
    "renders finite coordinates for $count extreme objectives",
    ({ count, chart }) => {
      const result = (value: number) => ({
        primary: {
          score: value,
          cost: value,
          ...(count === 3 && { memory: value }),
        },
        auxiliary: count === 2 ? { memory: value } : {},
        selected_runs: [1],
      });
      const snapshot = {
        as_of_seq: 2,
        task: {
          primary: [
            { key: "score", direction: "max" },
            { key: "cost", direction: "min" },
            { key: "memory", direction: "min" },
          ].slice(0, count),
          auxiliary: count === 2 ? [{ key: "memory", direction: "min" }] : [],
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
      expect(markup).toContain(`aria-label="${chart}"`);
      expect(markup).not.toMatch(/NaN|Infinity/);
    },
  );
});

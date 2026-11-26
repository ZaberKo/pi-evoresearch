import { describe, expect, it } from "vitest";
import {
  compileMetricFilter,
  insertMetricCompletion,
  matchesWorkerText,
  metricCompletions,
  metricFilterExample,
  populationFilterMetrics,
} from "../../src/domain/population-filter.js";
import { WORKER_STATUSES } from "../../src/protocol/index.js";

const metrics = populationFilterMetrics({
  primary: [{ key: "loss", direction: "min", description: "Loss" }],
  auxiliary: [
    { key: "latency_ms", direction: "min", description: "Latency" },
    { key: "mAP@0.5", direction: "max", description: "Precision" },
    { key: "notes", description: "Run notes" },
  ],
});

const worker = {
  status: "completed" as const,
  result: {
    primary: { loss: 0.2 },
    auxiliary: { latency_ms: 25, "mAP@0.5": 0.8, notes: ["good"] },
    selected_runs: [1],
  },
};

describe("Population metric filters", () => {
  it("reads declared numeric results and uses JavaScript operator precedence", () => {
    expect(
      compileMetricFilter(
        "loss < 0.3 || latency_ms < 20 && loss > 1",
        metrics,
      )?.matches(worker),
    ).toBe(true);
    expect(
      compileMetricFilter(
        "(loss < 0.3 || latency_ms < 20) && loss > 1",
        metrics,
      )?.matches(worker),
    ).toBe(false);
    expect(
      compileMetricFilter(
        '!(loss > 0.2 || latency_ms > 30) && "mAP@0.5" >= 8e-1',
        metrics,
      )?.matches(worker),
    ).toBe(true);
    expect(
      compileMetricFilter("loss !== -0.2 && loss == +0.2", metrics)?.matches(
        worker,
      ),
    ).toBe(true);
    expect(compileMetricFilter("  ", metrics)).toBeNull();
  });

  it("excludes every non-completed Worker even through negation or OR", () => {
    const filter = compileMetricFilter(
      "!(loss > 0.2) || latency_ms < 0",
      metrics,
    )!;
    for (const status of WORKER_STATUSES)
      expect(filter.matches({ ...worker, status })).toBe(
        status === "completed",
      );
    expect(filter.matches({ ...worker, result: null })).toBe(false);
    expect(
      filter.matches({
        ...worker,
        result: { ...worker.result, primary: { loss: NaN } },
      }),
    ).toBe(false);
  });

  it.each([
    ["notes == 1", "Unknown numeric metric"],
    ["missing > 0", "Unknown numeric metric"],
    ["loss > Infinity", "finite number"],
    ["loss >= 1e309", "finite number"],
    ['loss == "0.2"', "finite number"],
    ["loss = 0.2", "Use == for equality"],
    ["(loss > 0", "Unclosed ( at character"],
    ["loss > 0; latency_ms < 30", "Use metric comparisons"],
    ["loss < 0.3 & latency_ms < 30", "Use metric comparisons"],
    ["loss < 0.3 ? true : false", "Use metric comparisons"],
    ["calculate(loss)", "Use metric comparisons"],
    ["result.loss > 0", "Put a metric name"],
    ["loss > " + "(".repeat(1024) + "1", "Use at most"],
  ])("provides an actionable error for %s", (expression, message) => {
    expect(() => compileMetricFilter(expression, metrics)).toThrow(message);
  });

  it("completes the metric under the caret and quotes names with punctuation", () => {
    const input = "loss <= 0.2 && !(latxyz >= 40)";
    const start = input.indexOf("latxyz");
    expect(metricCompletions(metrics, input, start + 3)).toMatchObject({
      from: start,
      to: start + "latxyz".length,
      choices: [{ value: "latency_ms", source: "auxiliary" }],
    });
    expect(metricCompletions(metrics, "loss < 1e", 9)).toBeNull();
    expect(metricCompletions(metrics, "loss", 4)).toBeNull();
    expect(metricCompletions(metrics, "!ma", 3)?.choices[0]?.value).toBe(
      '"mAP@0.5"',
    );
    const quoted = 'loss < 0.3 && "mAP@0.5" >= 0.8';
    const beforeQuote = quoted.indexOf('"');
    expect(
      insertMetricCompletion(
        quoted,
        metricCompletions(metrics, quoted, beforeQuote)!,
        "latency_ms",
      ),
    ).toEqual({
      value: "loss < 0.3 && latency_ms >= 0.8",
      cursor: beforeQuote + "latency_ms".length,
    });
    expect(metricFilterExample(metrics[0], worker.result)).toBe("loss <= 0.2");
  });
});

it("matches literal text only in proposal descriptions", () => {
  const worker = {
    worker_id: "ABC123",
    description: "Tune the model",
    assignment: { file_path: "assignment.md", content: "Use loss >= 0.2" },
    report: { file_path: "report.md", content: "Verified cache savings" },
  };
  expect(matchesWorkerText(worker, "the model")).toBe(true);
  expect(matchesWorkerText(worker, "bc12")).toBe(false);
  expect(matchesWorkerText(worker, "loss >= 0.2")).toBe(false);
  expect(matchesWorkerText(worker, "cache savings")).toBe(false);
});

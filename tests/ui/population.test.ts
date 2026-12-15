import { resolve } from "node:path";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { describe, expect, it } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../../src/protocol/index.js";
import { populationView } from "../../src/ui/population.js";
import { workerMetrics, workerMetricSummary } from "../../src/ui/metrics.js";

function fixture(count = 80) {
  const snapshot = {
    task: {
      base_branch: "evo-baseline-aaaaaaa",
      primary: [{ key: "quality", direction: "max" }],
      auxiliary: [{ key: "energy" }, { key: "notes" }],
    },
    research: {
      baseline: baselineFixture("/project", "a".repeat(40), {
        primary: { quality: 0 },
        auxiliary: { energy: 0, notes: "Baseline observation" },
      }),
      ...researchFixtureDocuments({
        base_branch: "evo-baseline-aaaaaaa",
        primary: [{ key: "quality", direction: "max" }],
        auxiliary: [{ key: "energy" }, { key: "notes" }],
      }),
    },
    workers: Array.from({ length: count }, (_, i) => ({
      worker_id: "worker-" + i,
      status: "completed",

      description: "Implementation " + i,

      assignment: {
        file_path: resolve(
          resolve("/worktrees/worker-" + i, "evo-worker"),
          "assignment.md",
        ),
        content: "Implementation " + i,
      },
      branch: "evo-worker-" + i,
      worktree_path: "/worktrees/worker-" + i,
      result: {
        ...{
          primary: { quality: i + 0.123456789123 },
          auxiliary: { energy: i, notes: "Observation " + i },
        },
        selected_runs: [1],
      },
    })),
  } as unknown as Snapshot;
  return {
    snapshot,
    rows: snapshot.workers,
    index: 0,
    width: 120,
    height: 25,
    scroll: 0,
  };
}

describe("population metric inspector", () => {
  it("labels the baseline commit, keeps inherited Workers flat, and starts assignments on a new line", () => {
    const options = { ...fixture(3), width: 160, height: 70, listStart: 0 };
    options.rows[1]!.parent_worker_id = options.rows[0]!.worker_id;
    options.rows[2]!.parent_worker_id = options.rows[1]!.worker_id;
    const view = populationView(options);
    const left = view.lines;
    const headers = left.filter((line) => line.includes("Worker worker-"));
    expect(headers.map((line) => line.indexOf("Worker worker-"))).toEqual([
      2, 2, 2,
    ]);
    expect(left.join("\n")).not.toMatch(/[├└⊞]/);
    expect(left.join("\n")).toContain("Baseline  commit aaaaaaaaaaaa");
    const right = populationView({ ...options, page: "details" }).lines.map(
      (line) => line.trimEnd(),
    );
    const assignment = right.findIndex((line) => line === "Assignment:");
    expect(assignment).toBeGreaterThan(0);
    expect(right[assignment + 1]).toBe("Implementation 0");
  });
  it.each([44, 120])(
    "keeps list and detail pages full height at width %i",
    (width) => {
      for (const page of ["list", "details"] as const) {
        const options = { ...fixture(0), width, height: 50, index: -1 };
        const short = populationView({ ...options, page });
        options.snapshot.research.baseline.result.auxiliary.notes = Array.from(
          { length: 100 },
          (_, i) => `Observation ${i}`,
        );
        const long = populationView({ ...options, page, scroll: 80 });
        for (const view of [short, long]) {
          expect(view.lines).toHaveLength(50);
          expect(view.contentHeight).toBe(48);
          expect(view.lines[1]).toBe(page === "list" ? "─".repeat(width) : "");
          if (page === "list") expect(view.lines[0]).toMatch(/Items 1–1\/1$/);
          expect(view.lines.join("\n")).not.toContain(" │ ");
          expect(view.lines.every((line) => visibleWidth(line) <= width)).toBe(
            true,
          );
        }
        if (page === "details") {
          expect(short.lines[0]).toMatch(/^Baseline(?:  PF)?$/);
          expect(long.lines[0]).toMatch(/^Baseline.*Lines \d+–\d+\/\d+$/);
        }
      }
    },
  );
  it("wraps list descriptions and metrics when the whole item fits", () => {
    const options = { ...fixture(2), height: 28 };
    options.rows[0]!.description =
      "Long description ".repeat(60) + "LAST_DESCRIPTION_WORD";
    options.snapshot.task.primary.push({
      key: "last_primary_metric_with_long_name",
      direction: "min",
      description: "",
    });
    const text = populationView(options).lines.join("\n");
    expect(text).toContain("LAST_DESCRIPTION_WORD");
    expect(text.replace(/\s+/g, "")).toContain(
      "last_primary_metric_with_long_name",
    );
  });

  it("keeps complete items at both edges of the list", () => {
    const options = { ...fixture(6), width: 80, index: 2 };
    options.rows[2]!.description = "A wrapped description ".repeat(10);
    const full = populationView({ ...options, height: 100 });
    const item =
      "list" in full
        ? full.list.items.find(({ index }) => index === options.index)!
        : expect.unreachable("Expected a list view");
    const height = item.height + 4; // Two spare content rows cannot fit another item.

    for (const listStart of [options.index, options.index + 2]) {
      const view = populationView({ ...options, height, listStart });
      expect(view.lines[0]).toContain("Items 4–4/7");
      expect(view.lines.slice(2, 2 + item.height)).toEqual(
        full.lines.slice(item.y, item.y + item.height),
      );
      expect(view.lines.slice(2 + item.height)).toEqual(["", ""]);
    }
  });

  it("shows an oversized item as a single list entry and keeps its content in details", () => {
    const options = { ...fixture(2), width: 80, height: 6 };
    options.rows[0]!.description = "Long description ".repeat(40) + "LAST_WORD";
    const view = populationView({ ...options, listStart: 1 });
    expect(view.lines[0]).toContain("Items 2–2/3");
    expect(view.lines[2]).toContain("› Worker worker-0");
    expect(view.lines[2]).toContain("↵ details");
    expect(view.lines.slice(3)).toEqual(["", "", ""]);
    expect(
      populationView({ ...options, page: "details", scroll: 1000 }).lines.join(
        "\n",
      ),
    ).toContain("LAST_WORD");
  });
  it.each([44, 120])(
    "shows the baseline with all measurements before any Workers at width %i",
    (width) => {
      const options = { ...fixture(0), width, index: -1, height: 25 };
      let text = "";
      for (const scroll of [0, 10, 20]) {
        const view = populationView({ ...options, page: "details", scroll });
        text += view.lines.join("\n");
        expect(view.lines.length).toBeLessThanOrEqual(options.height);
        expect(view.lines.every((line) => visibleWidth(line) <= width)).toBe(
          true,
        );
      }
      expect(text).toContain("Baseline");
      expect(text).toContain("Primary objectives");
      expect(text).toContain("Auxiliary observables");
      expect(text).toContain("Baseline observation");
      expect(text.replace(/\s+/g, "")).toContain("Baselinedirectory:");
    },
  );

  it.each([44, 80, 120, 180])(
    "keeps each selected Worker's metrics visible at width %i, even late in a large population",
    (width) => {
      const options = { ...fixture(), width };
      for (let index = 0; index < options.rows.length; index++) {
        const view = populationView({ ...options, page: "details", index });
        const text = view.lines.join("\n");
        expect(text).toContain("Primary objectives");
        expect(text).toContain("Auxiliary observables");
        expect(text).toContain("Observation " + index);
        expect(text.replace(/\s+/g, "")).toContain(
          String(index + 0.123456789123),
        );
        expect(text).toMatch(new RegExp("energy:\\s+" + index + "(?:\\s|$)"));
        expect("scroll" in view && view.scroll).toBe(0);
        expect(view.lines.length).toBeLessThanOrEqual(options.height);
        expect(view.lines.every((line) => visibleWidth(line) <= width)).toBe(
          true,
        );
      }
    },
  );

  it("scrolls long structured observations without moving the list selection or losing later values", () => {
    const options = fixture();
    options.index = 70;
    options.height = 14;
    const worker = options.rows[70]!;
    worker.result!.auxiliary.notes = Array.from({ length: 40 }, (_, i) => ({
      sample: "样本" + i,
      message: "Observation " + i,
    }));
    let text = "";
    for (let scroll = 0; scroll < 260; scroll += 10) {
      const view = populationView({ ...options, page: "details", scroll });
      expect(view.lines[0]).toContain("Worker worker-70");
      expect(view.lines.length).toBeLessThanOrEqual(options.height);
      text += view.lines.join("\n");
    }
    expect(text).toContain("样本0");
    expect(text).toContain("样本39");
    expect(text).toContain("Worktree: Not checked out");
    expect(
      populationView({
        ...options,
        page: "details",
        index: 71,
        scroll: 0,
      }).lines.join("\n"),
    ).toContain("71.123456789123");
  });

  it("preserves zero, false, missing fields and long metric names without inventing values", () => {
    const { snapshot } = fixture(1);
    const worker = snapshot.workers[0]!;
    snapshot.task.primary.push({
      key: "very_long_primary_metric_name",
      direction: "min",
      description: "",
    });
    worker.result!.auxiliary.notes = false;
    const text = workerMetrics(worker, snapshot.task, 35).join("\n");
    expect(text).toContain("very_long_primary_metric_name ↓ minimize:");
    expect(text).toContain("Not measured");
    expect(text).toMatch(/energy:\s+0/);
    expect(text).toMatch(/notes:\s+false/);
    const unmeasured = {
      ...worker,
      status: "running",
      result: null,
    } as Worker;
    expect(workerMetrics(unmeasured, snapshot.task).join("\n")).not.toMatch(
      /:\s+0/,
    );
    expect(workerMetricSummary(worker, snapshot.task)[0]).toContain("0.123457");
    expect(text).toContain("0.123456789123");
  });

  it("renders a task without auxiliary observations", () => {
    const options = fixture(1);
    const { snapshot } = options;
    snapshot.task.auxiliary = [];
    snapshot.research.baseline.result.auxiliary = {};
    const worker = snapshot.workers[0]!;
    worker.result!.auxiliary = {};
    const text = workerMetrics(worker, snapshot.task).join("\n");
    expect(text).toContain("Auxiliary observables\n  None defined");
    expect(workerMetricSummary(worker, snapshot.task)[1]).toBe(
      "Aux: No numeric values",
    );
    for (const index of [-1, 0])
      expect(
        populationView({ ...options, page: "details", index }).lines.join("\n"),
      ).toContain("None defined");
  });

  it("distinguishes an explicitly recorded null observation from a missing field", () => {
    const { snapshot } = fixture(1);
    const worker = snapshot.workers[0]!;
    worker.result!.auxiliary.notes = null;
    delete worker.result!.auxiliary.energy;
    const text = workerMetrics(worker, snapshot.task).join("\n");
    expect(text).toMatch(/notes:\s+null/);
    expect(text).toMatch(/energy:\s+Not measured/);
  });

  it("does not display prototype methods for omitted observations", () => {
    const { snapshot } = fixture(1);
    snapshot.task.auxiliary = [
      { key: "toString", description: "Optional text observation" },
      { key: "constructor", description: "Named observation" },
    ];
    const worker = snapshot.workers[0]!;
    worker.result!.auxiliary = { constructor: "Measured constructor field" };
    const text = workerMetrics(worker, snapshot.task).join("\n");
    expect(text).toMatch(/toString:\s+Not measured/);
    expect(text).toMatch(/constructor:\s+Measured constructor field/);
    expect(text).not.toContain("function");
  });

  it.each([4, 8, 15])(
    "fits short terminals with only %i content rows",
    (height) => {
      const options = { ...fixture(), height, width: 44, index: 79 };
      for (const scroll of [0, 10000]) {
        const view = populationView({ ...options, page: "details", scroll });
        expect(view.lines.length).toBeLessThanOrEqual(height);
        expect(view.lines.every((line) => visibleWidth(line) <= 44)).toBe(true);
      }
    },
  );
});

it("shows experiment waiting separately from Worker lifecycle and preserves metrics", () => {
  const options = fixture(1);
  options.snapshot.workers[0]!.status = "running";
  options.snapshot.evaluation_queue = [options.snapshot.workers[0]!.worker_id];
  const text = populationView({ ...options, page: "details" }).lines.join("\n");
  expect(text).toContain("waiting for experiment");
  expect(text).toContain("Primary objectives");
  expect(text).toContain("Auxiliary observables");
});

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { workerLabel, workerStatus } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import {
  Text,
  replaceControlCharacters,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { spread } from "./chrome.js";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import { statusLabel, surface } from "./style.js";

export type PopulationPage = "list" | "details";

interface PopulationListGeometry {
  count: number;
  heightAt(index: number): number;
}

export interface PopulationListLayout extends PopulationListGeometry {
  items: { y: number; height: number; index: number }[];
}

/** Walk whole items from a boundary until the available height is used. */
export function populationListBoundary(
  list: PopulationListGeometry,
  boundary: number,
  height: number,
  direction: -1 | 1,
): number {
  while (height > 0) {
    const index = direction === 1 ? boundary : boundary - 1;
    if (index < 0 || index >= list.count) break;
    const itemHeight = list.heightAt(index);
    if (itemHeight > height) break;
    height -= itemHeight;
    boundary += direction;
  }
  return boundary;
}

export function populationListRange(
  list: PopulationListGeometry,
  height: number,
  selected: number,
  requested = 0,
) {
  const earliest = populationListBoundary(list, selected + 1, height, -1);
  const start = Math.max(earliest, Math.min(requested, selected));
  return { start, end: populationListBoundary(list, start, height, 1) };
}

export function populationFrontier(snapshot: Snapshot): ReadonlySet<string> {
  return new Set(
    paretoFront(resultPoints(snapshot), snapshot.task.primary).map(
      (point) => point.id,
    ),
  );
}

/** A single full-height page: either the population list or one candidate's details. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: Worker[];
  index: number;
  width: number;
  height: number;
  scroll: number;
  theme?: Theme;
  listStart?: number;
  page?: PopulationPage;
  filter?: string;
  metricFilter?: string;
  frontierIds?: ReadonlySet<string>;
}): { lines: string[]; contentHeight: number } & (
  { list: PopulationListLayout; listStart: number } | { scroll: number }
) {
  const { snapshot, rows, index, width, height } = options;
  const paint = (color: Parameters<Theme["fg"]>[0], text: string) =>
    options.theme?.fg(color, text) ?? text;
  const heading = (title: string) => paint("accent", title);
  const worker = rows[index];
  const task = snapshot.task;
  const status = (w: Worker) => {
    const state = workerStatus(snapshot, w);
    return options.theme ? statusLabel(options.theme, state) : state;
  };
  const pf = options.frontierIds ?? populationFrontier(snapshot);
  const frontier = (id: string) =>
    pf.has(id) ? "  " + paint("success", "PF") : "";
  const page = options.page ?? "list";
  const textWidth = Math.max(1, width);
  const contentHeight = Math.max(0, height - 2);
  const frame = (title: string, range: string, body: string[]) =>
    height <= 0
      ? []
      : [
          spread(
            title,
            paint("dim", range),
            width,
            page === "list" ? 12 : undefined,
          ),
          ...(height >= 2
            ? [
                page === "list"
                  ? paint("borderMuted", "─".repeat(Math.max(0, width)))
                  : "",
              ]
            : []),
          ...body,
          ...Array(contentHeight - body.length).fill(""),
        ];

  if (page === "details") {
    const details = new Text(
      (worker
        ? [
            ...(worker.last_error?.message
              ? [paint("error", "Error: " + worker.last_error.message), ""]
              : []),
            ...workerMetrics(worker, task, textWidth, heading),
            "",
            paint("accent", "Code"),
            "Parent: " + (worker.parent_worker_id ?? "baseline"),
            "Branch: " + worker.branch,
            "Worktree: " +
              (existsSync(join(worker.worktree_path, ".git"))
                ? worker.worktree_path
                : "Not checked out"),
            "Final commit: " + (worker.final_commit ?? "Not delivered"),
            "",
            paint("accent", "Assignment:"),
            worker.assignment.content || workerDescription(worker),
            ...(worker.assignment.content &&
            worker.description &&
            worker.description !== worker.assignment.content
              ? ["", heading("Description"), worker.description]
              : []),
            ...(worker.cancellation
              ? [
                  "Cancellation requested by Researcher: " +
                    worker.cancellation.reason,
                ]
              : []),
          ]
        : [
            ...workerMetrics(
              { result: snapshot.research.baseline.result },
              task,
              textWidth,
              heading,
            ),
            "",
            "Branch: " + snapshot.task.base_branch,
            "Commit: " + snapshot.research.baseline.commit,
            "Baseline directory: " + snapshot.research.baseline.directory,
            "Runs: " +
              snapshot.research.baseline.result.selected_runs
                .map((n) => "run-" + n)
                .join(", "),
            ...(rows.length ? [] : ["No matching Workers."]),
          ]
      ).join("\n"),
      0,
      0,
    ).render(textWidth);
    const scroll = Math.max(
      0,
      Math.min(options.scroll, details.length - contentHeight),
    );
    const body = details.slice(scroll, scroll + contentHeight);
    const title = worker
      ? paint("text", workerLabel(worker.worker_id)) +
        "  " +
        status(worker) +
        frontier(worker.worker_id)
      : paint("text", "Baseline") + frontier("baseline");
    const range =
      details.length > contentHeight && body.length
        ? `Lines ${scroll + 1}–${scroll + body.length}/${details.length}`
        : "";
    return { lines: frame(title, range, body), contentHeight, scroll };
  }

  // Measuring a boundary needs only the rows it crosses and the first one
  // that no longer fits. A jump to the last Worker never wraps earlier pages.
  const renderedItems = new Map<number, string[]>();
  const itemAt = (entry: number) => {
    const existing = renderedItems.get(entry);
    if (existing) return existing;
    const row = rows[entry - 1];
    const block = row
      ? [
          (entry - 1 === index ? "› " : "  ") +
            paint(
              entry - 1 === index ? "accent" : "text",
              workerLabel(row.worker_id),
            ) +
            "  " +
            status(row) +
            frontier(row.worker_id),
          "    " + workerDescription(row),
          ...workerMetricSummary(row, task).map((line) => "    " + line),
        ]
      : [
          (worker ? "  " : "› ") +
            paint("accent", "Baseline") +
            paint(
              "muted",
              "  commit " + snapshot.research.baseline.commit.slice(0, 12),
            ) +
            frontier("baseline"),
          ...workerMetricSummary(
            { result: snapshot.research.baseline.result },
            task,
          ).map((line) => "    " + line),
        ];
    const rendered = block.flatMap((line, row) => {
      const indent =
        row === 0 ? "" : " ".repeat(Math.min(4, Math.max(0, textWidth - 1)));
      return new Text(row === 0 ? line : line.slice(4), 0, 0)
        .render(Math.max(1, textWidth - indent.length))
        .map((part) => indent + part);
    });
    const lines =
      rendered.length <= contentHeight
        ? rendered
        : [truncateToWidth(block[0]! + paint("dim", "  ↵ details"), textWidth)];
    renderedItems.set(entry, lines);
    return lines;
  };
  const list = {
    count: rows.length + 1,
    heightAt: (entry: number) => itemAt(entry).length,
  };
  const { start: listStart, end: listEnd } = populationListRange(
    list,
    contentHeight,
    index + 1,
    options.listStart,
  );
  const body: string[] = [];
  const items: PopulationListLayout["items"] = [];
  for (let entry = listStart; entry < listEnd; entry++) {
    const item = itemAt(entry);
    const itemIndex = entry - 1; // Baseline comes before the first Worker.
    items.push({ y: 2 + body.length, height: item.length, index: itemIndex });
    for (const line of item)
      body.push(
        options.theme && itemIndex === index
          ? surface(options.theme, line, textWidth, true)
          : line,
      );
  }
  const title =
    paint("accent", "Population") +
    paint(
      "muted",
      `  Baseline + ${rows.length} ${options.metricFilter ? "matching " : ""}${rows.length === 1 ? "Worker" : "Workers"}` +
        (options.metricFilter
          ? `  metrics “${replaceControlCharacters(options.metricFilter.replace(/\s*\n\s*/g, " "))}”`
          : options.filter
            ? `  filter “${options.filter}”`
            : ""),
    );
  const range = items.length
    ? `Items ${listStart + 1}–${listEnd}/${list.count}`
    : "";
  return {
    lines: frame(title, range, body),
    contentHeight,
    listStart,
    list: { ...list, items },
  };
}

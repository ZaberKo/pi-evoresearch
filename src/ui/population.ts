import type { Theme } from "@earendil-works/pi-coding-agent";
import { workerLabel, workerStatus } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { spread } from "./chrome.js";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import { statusLabel, surface } from "./style.js";

export type PopulationPage = "list" | "details";

export interface PopulationListLayout {
  heights: number[];
  items: { y: number; height: number; index: number }[];
}

/** Walk whole items from a boundary until the available height is used. */
export function populationListBoundary(
  heights: readonly number[],
  boundary: number,
  height: number,
  direction: -1 | 1,
): number {
  while (true) {
    const itemHeight = heights[direction === 1 ? boundary : boundary - 1];
    if (itemHeight === undefined || itemHeight > height) return boundary;
    height -= itemHeight;
    boundary += direction;
  }
}

export function populationListRange(
  heights: readonly number[],
  height: number,
  selected: number,
  requested = 0,
) {
  const earliest = populationListBoundary(heights, selected + 1, height, -1);
  const start = Math.max(earliest, Math.min(requested, selected));
  return { start, end: populationListBoundary(heights, start, height, 1) };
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
  const pf = new Set(
    paretoFront(resultPoints(snapshot), task.primary).map((point) => point.id),
  );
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
            "Worktree: " + worker.worktree_path,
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

  const blocks = [
    [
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
    ],
    ...rows.map((w, i) => {
      return [
        (i === index ? "› " : "  ") +
          paint(i === index ? "accent" : "text", workerLabel(w.worker_id)) +
          "  " +
          status(w) +
          frontier(w.worker_id),
        "    " + workerDescription(w),
        ...workerMetricSummary(w, task).map((line) => "    " + line),
      ];
    }),
  ];
  const list = blocks.map((block) => {
    const rendered = block.flatMap((line, row) => {
      const indent =
        row === 0 ? "" : " ".repeat(Math.min(4, Math.max(0, textWidth - 1)));
      return new Text(row === 0 ? line : line.slice(4), 0, 0)
        .render(Math.max(1, textWidth - indent.length))
        .map((part) => indent + part);
    });
    return rendered.length <= contentHeight
      ? rendered
      : [truncateToWidth(block[0]! + paint("dim", "  ↵ details"), textWidth)];
  });
  const listHeights = list.map((item) => item.length);
  const { start: listStart, end: listEnd } = populationListRange(
    listHeights,
    contentHeight,
    index + 1,
    options.listStart,
  );
  const body: string[] = [];
  const items: PopulationListLayout["items"] = [];
  for (let entry = listStart; entry < listEnd; entry++) {
    const item = list[entry]!;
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
      `  Baseline + ${rows.length} Workers` +
        (options.filter ? `  filter “${options.filter}”` : ""),
    );
  const range = items.length
    ? `Items ${listStart + 1}–${listEnd}/${list.length}`
    : "";
  return {
    lines: frame(title, range, body),
    contentHeight,
    listStart,
    list: { heights: listHeights, items },
  };
}

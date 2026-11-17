import type { Theme } from "@earendil-works/pi-coding-agent";
import { workerLabel, workerStatus } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import { Text } from "@earendil-works/pi-tui";
import { spread } from "./chrome.js";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import { statusLabel, surface } from "./style.js";

export type PopulationPage = "list" | "details";

/** A single full-height page: either the population list or one candidate's details. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: Worker[];
  index: number;
  width: number;
  height: number;
  scroll: number;
  theme?: Theme;
  listScroll?: number;
  page?: PopulationPage;
  filter?: string;
}): {
  lines: string[];
  scroll: number;
  listScroll: number;
  contentHeight: number;
  listItems: { y: number; index: number }[];
} {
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
  const listWidth = Math.max(1, width);
  const detailWidth = listWidth;
  const contentHeight = Math.max(0, height - 2);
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
  const listOwners: number[] = [];
  const list = blocks.flatMap((block, i) => {
    const rendered = block.flatMap((line, row) => {
      const indent =
        row === 0 ? "" : " ".repeat(Math.min(4, Math.max(0, listWidth - 1)));
      return new Text(row === 0 ? line : line.slice(4), 0, 0)
        .render(Math.max(1, listWidth - indent.length))
        .map((part) => indent + part);
    });
    const lines =
      options.theme && i - 1 === index
        ? rendered.map((line) => surface(options.theme!, line, listWidth, true))
        : rendered;
    listOwners.push(...lines.map(() => i - 1));
    return lines;
  });
  const listCapacity = contentHeight;
  const selectedLine = Math.max(0, listOwners.indexOf(index));
  const listScroll = Math.max(
    0,
    Math.min(
      options.listScroll ?? selectedLine - Math.floor(listCapacity / 2),
      list.length - listCapacity,
    ),
  );
  const details = new Text(
    (worker
      ? [
          ...(worker.last_error?.message
            ? [paint("error", "Error: " + worker.last_error.message), ""]
            : []),
          ...workerMetrics(worker, task, detailWidth, heading),
          "",
          paint("accent", "Code"),
          "Parent: " + (worker.parent_worker_id ?? "baseline"),
          "Branch: " + worker.branch,
          "Worktree: " + worker.worktree_path,
          "Final commit: " + (worker.final_commit ?? "Not delivered"),
          "",
          paint("accent", "Assignment:"),
          worker.assignment.content || workerDescription(worker),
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
            detailWidth,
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
  ).render(detailWidth);
  const detailHeight = contentHeight;
  const scroll = Math.max(
    0,
    Math.min(options.scroll, details.length - detailHeight),
  );
  const content = page === "list" ? list : details;
  const offset = page === "list" ? listScroll : scroll;
  const title =
    page === "list"
      ? paint("accent", "Population") +
        paint(
          "muted",
          `  Baseline + ${rows.length} Workers` +
            (options.filter ? `  filter “${options.filter}”` : ""),
        )
      : worker
        ? paint("text", workerLabel(worker.worker_id)) +
          "  " +
          status(worker) +
          frontier(worker.worker_id)
        : paint("text", "Baseline") + frontier("baseline");
  const body = content.slice(offset, offset + contentHeight);
  const listItems =
    page === "list"
      ? listOwners
          .slice(listScroll, listScroll + body.length)
          .map((index, y) => ({ index, y: y + 2 }))
      : [];
  const first = listItems.at(0);
  const last = listItems.at(-1);
  // Baseline has index -1. All wrapped lines of an entry share its index.
  const range = paint(
    "dim",
    page === "list"
      ? first && last
        ? `Items ${first.index + 2}–${last.index + 2}/${blocks.length}`
        : ""
      : content.length > contentHeight && body.length
        ? `Lines ${offset + 1}–${offset + body.length}/${content.length}`
        : "",
  );
  const lines =
    height <= 0
      ? []
      : [
          spread(title, range, width, page === "list" ? 12 : undefined),
          ...(height >= 2
            ? [
                page === "list"
                  ? paint("borderMuted", "─".repeat(Math.max(0, width)))
                  : "",
              ]
            : []),
          ...body,
          ...Array(Math.max(0, contentHeight - body.length)).fill(""),
        ];
  return { lines, scroll, listScroll, contentHeight, listItems };
}

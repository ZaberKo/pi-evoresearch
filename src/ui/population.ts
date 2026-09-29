import { workerLabel } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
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
  const worker = rows[index];
  const task = snapshot.task;
  const status = (w: Worker) =>
    snapshot.evaluation_queue?.includes(w.worker_id)
      ? "waiting for experiment"
      : w.status;
  const pf = new Set(
    paretoFront(resultPoints(snapshot), task.primary).map((point) => point.id),
  );
  const page = options.page ?? "list";
  const listWidth = Math.max(1, width);
  const detailWidth = listWidth;
  const contentHeight = Math.max(0, height - 3);
  const blocks = [
    [
      (worker ? "  " : "› ") +
        paint("accent", "Baseline") +
        " · commit " +
        snapshot.research.baseline.commit.slice(0, 12) +
        (pf.has("baseline") ? paint("success", " · PF") : ""),
      ...workerMetricSummary(
        { result: snapshot.research.baseline.result },
        task,
      ).map((line) => "    " + line),
    ],
    ...rows.map((w, i) => {
      return [
        (i === index ? "› " : "  ") +
          paint(i === index ? "accent" : "text", workerLabel(w.worker_id)) +
          " · " +
          (options.theme ? statusLabel(options.theme, status(w)) : status(w)) +
          (pf.has(w.worker_id) ? paint("success", " · PF") : ""),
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
          paint("accent", workerLabel(worker.worker_id)) +
            " · " +
            (options.theme
              ? statusLabel(options.theme, status(worker))
              : status(worker)) +
            (pf.has(worker.worker_id) ? " · PF" : ""),
          ...workerMetrics(worker, task, detailWidth),
          "",
          paint("accent", "Code"),
          "Parent: " + (worker.parent_worker_id ?? "baseline"),
          "Branch: " + worker.branch,
          "Worktree: " + worker.worktree_path,
          "Commit: " +
            (worker.final_commit ?? worker.candidate_commit ?? "Not committed"),
          "",
          paint("accent", "Assignment:"),
          workerDescription(worker),
          worker.assignment.content,
          ...(worker.cancellation
            ? [
                "Cancellation requested by Researcher: " +
                  worker.cancellation.reason,
              ]
            : []),
          ...(worker.last_error?.message
            ? ["Error: " + worker.last_error?.message]
            : []),
        ]
      : [
          paint("accent", "Baseline · prepared before research") +
            (pf.has("baseline") ? " · PF" : ""),
          ...workerMetrics(
            { result: snapshot.research.baseline.result },
            task,
            detailWidth,
          ),
          "",
          "Branch: " + snapshot.task.base_branch,
          "Commit: " + snapshot.research.baseline.commit,
          "Evidence: " + snapshot.research.baseline.directory,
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
      ? `Population · Baseline + ${rows.length} Workers · ↑↓ select · Enter details`
      : `${worker ? workerLabel(worker.worker_id) : "Baseline"} · Details · Esc back`;
  const body = content.slice(offset, offset + contentHeight);
  const lines =
    height <= 0
      ? []
      : [
          truncateToWidth(paint("accent", title), width),
          ...(height >= 3
            ? [paint("border", "─".repeat(Math.max(0, width)))]
            : []),
          ...body,
          ...Array(Math.max(0, contentHeight - body.length)).fill(""),
          ...(height >= 2
            ? [
                truncateToWidth(
                  paint(
                    "muted",
                    `${page === "list" ? "List" : "Details"} ${contentHeight && content.length ? offset + 1 : 0}–${Math.min(content.length, offset + contentHeight)}/${content.length} · scroll`,
                  ),
                  width,
                ),
              ]
            : []),
        ];
  const listItems =
    page === "list"
      ? listOwners
          .slice(listScroll, listScroll + contentHeight)
          .map((index, y) => ({ index, y: y + 2 }))
      : [];
  return { lines, scroll, listScroll, contentHeight, listItems };
}

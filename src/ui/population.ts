import { workerLabel } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { statusLabel, surface } from "./style.js";

export type PopulationPane = "list" | "details";
export interface PopulationRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Fixed viewports: content never determines the split or pane height. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: Worker[];
  index: number;
  width: number;
  height: number;
  scroll: number;
  theme?: Theme;
  listScroll?: number;
  focus?: PopulationPane;
}): {
  lines: string[];
  scroll: number;
  listScroll: number;
  regions: Record<PopulationPane, PopulationRegion>;
  contentRegions: Record<PopulationPane, PopulationRegion>;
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
  const wide = width >= 110;
  const listWidth = wide ? Math.floor(width * 0.45) : width;
  const detailWidth = wide ? width - listWidth - 3 : width;
  const listHeight = wide
    ? height
    : Math.max(0, Math.floor((height - 1) * 0.4));
  const regions = {
    list: { x: 0, y: 0, width: listWidth, height: listHeight },
    details: {
      x: wide ? listWidth + 3 : 0,
      y: wide ? 0 : listHeight + 1,
      width: detailWidth,
      height: wide ? height : Math.max(0, height - listHeight - 1),
    },
  };
  // A separator keeps heading and selected-item backgrounds from merging.
  const contentRegion = (region: PopulationRegion): PopulationRegion => ({
    ...region,
    y: region.y + 2,
    height: Math.max(0, region.height - 3),
  });
  const contentRegions = {
    list: contentRegion(regions.list),
    details: contentRegion(regions.details),
  };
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
  const listCapacity = contentRegions.list.height;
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
  const detailHeight = contentRegions.details.height;
  const scroll = Math.max(
    0,
    Math.min(options.scroll, details.length - detailHeight),
  );
  const pane = (
    name: PopulationPane,
    title: string,
    content: string[],
    offset: number,
  ): string[] => {
    const region = regions[name];
    const capacity = contentRegions[name].height;
    if (region.height <= 0) return [];
    const label = paint(
      options.focus === name ? "accent" : "muted",
      (options.focus === name ? "▸ " : "  ") + title,
    );
    const heading = options.theme
      ? surface(options.theme, label, region.width, options.focus === name)
      : truncateToWidth(label, region.width);
    if (region.height === 1) return [heading];
    const body = content.slice(offset, offset + capacity);
    return [
      heading,
      ...(region.height >= 3
        ? [paint("border", "─".repeat(region.width))]
        : []),
      ...body,
      ...Array(Math.max(0, capacity - body.length)).fill(""),
      truncateToWidth(
        paint(
          "muted",
          `${name === "list" ? "List" : "Details"} ${capacity ? offset + 1 : 0}–${Math.min(content.length, offset + capacity)}/${content.length} · scroll`,
        ),
        region.width,
      ),
    ];
  };
  const leftPane = pane(
    "list",
    (worker ? "Workers " + (index + 1) + "/" + rows.length : "Baseline") +
      " · ↑↓ select",
    list,
    listScroll,
  );
  const right = pane("details", "Details · ↑↓ scroll", details, scroll);
  const listItems = listOwners
    .slice(listScroll, listScroll + listCapacity)
    .map((index, y) => ({ index, y: contentRegions.list.y + y }));
  const lines = wide
    ? Array.from({ length: height }, (_, i) => {
        const left = truncateToWidth(leftPane[i] ?? "", listWidth);
        return (
          left +
          " ".repeat(Math.max(0, listWidth - visibleWidth(left))) +
          paint("border", " │ ") +
          (right[i] ?? "")
        );
      })
    : [
        ...leftPane,
        ...(height > 0 ? [paint("border", "─".repeat(width))] : []),
        ...right,
      ];
  return { lines, scroll, listScroll, regions, contentRegions, listItems };
}

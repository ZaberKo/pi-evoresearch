import { workerLabel } from "./agents.js";
import { workerDescription } from "../domain/worker.js";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { statusLabel, surface } from "./style.js";

export type PopulationPane = "tree" | "details";
export interface PopulationRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Fixed viewports: content never determines the split or pane height. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: { worker: Worker; depth: number }[];
  index: number;
  collapsed: ReadonlySet<string>;
  width: number;
  height: number;
  scroll: number;
  theme?: Theme;
  treeScroll?: number;
  focus?: PopulationPane;
}): {
  lines: string[];
  scroll: number;
  treeScroll: number;
  regions: Record<PopulationPane, PopulationRegion>;
  treeItems: { y: number; index: number }[];
} {
  const { snapshot, rows, index, collapsed, width, height } = options;
  const paint = (color: Parameters<Theme["fg"]>[0], text: string) =>
    options.theme?.fg(color, text) ?? text;
  const worker = rows[index]?.worker;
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
  const treeHeight = wide
    ? height
    : Math.max(0, Math.floor((height - 1) * 0.4));
  const regions = {
    tree: { x: 0, y: 0, width: listWidth, height: treeHeight },
    details: {
      x: wide ? listWidth + 3 : 0,
      y: wide ? 0 : treeHeight + 1,
      width: detailWidth,
      height: wide ? height : Math.max(0, height - treeHeight - 1),
    },
  };
  const blocks = [
    [
      (worker ? "  " : "› ") +
        paint("accent", "Baseline") +
        " · " +
        snapshot.research.baseline.commit.slice(0, 12) +
        (pf.has("baseline") ? paint("success", " · PF") : ""),
      ...workerMetricSummary(
        { result: snapshot.research.baseline.result },
        task,
      ).map((line) => "    " + line),
    ],
    ...rows.map(({ worker: w, depth }, i) => {
      const indent = "  ".repeat(Math.min(depth, 8));
      return [
        (i === index ? "› " : "  ") +
          indent +
          (collapsed.has(w.worker_id) ? "⊞ " : "├ ") +
          paint(i === index ? "accent" : "text", workerLabel(w.worker_id)) +
          " · " +
          (options.theme ? statusLabel(options.theme, status(w)) : status(w)) +
          (pf.has(w.worker_id) ? paint("success", " · PF") : ""),
        "    " + indent + workerDescription(w),
        ...workerMetricSummary(w, task).map((line) => "    " + indent + line),
      ];
    }),
  ];
  const treeOwners: number[] = [];
  const tree = blocks.flatMap((block, i) => {
    const rendered = new Text(block.join("\n"), 0, 0).render(listWidth);
    const lines =
      options.theme && i - 1 === index
        ? rendered.map((line) => surface(options.theme!, line, listWidth, true))
        : rendered;
    treeOwners.push(...lines.map(() => i - 1));
    return lines;
  });
  const treeCapacity = Math.max(0, treeHeight - 2);
  const selectedLine = Math.max(0, treeOwners.indexOf(index));
  const treeScroll = Math.max(
    0,
    Math.min(
      options.treeScroll ?? selectedLine - Math.floor(treeCapacity / 2),
      tree.length - treeCapacity,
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
          paint("accent", "Assignment: ") + workerDescription(worker),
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
  const detailHeight = Math.max(0, regions.details.height - 2);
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
    const capacity = Math.max(0, region.height - 2);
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
      ...body,
      ...Array(Math.max(0, capacity - body.length)).fill(""),
      truncateToWidth(
        paint(
          "muted",
          `${name === "tree" ? "Tree" : "Details"} ${capacity ? offset + 1 : 0}–${Math.min(content.length, offset + capacity)}/${content.length} · scroll`,
        ),
        region.width,
      ),
    ];
  };
  const list = pane(
    "tree",
    (worker ? "Workers " + (index + 1) + "/" + rows.length : "Baseline") +
      " · ↑↓ select",
    tree,
    treeScroll,
  );
  const right = pane("details", "Details · ↑↓ scroll", details, scroll);
  const treeItems = treeOwners
    .slice(treeScroll, treeScroll + treeCapacity)
    .map((index, y) => ({ index, y: regions.tree.y + 1 + y }));
  const lines = wide
    ? Array.from({ length: height }, (_, i) => {
        const left = truncateToWidth(list[i] ?? "", listWidth);
        return (
          left +
          " ".repeat(Math.max(0, listWidth - visibleWidth(left))) +
          paint("border", " │ ") +
          (right[i] ?? "")
        );
      })
    : [
        ...list,
        ...(height > 0 ? [paint("border", "─".repeat(width))] : []),
        ...right,
      ];
  return { lines, scroll, treeScroll, regions, treeItems };
}

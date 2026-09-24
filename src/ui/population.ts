import { workerDescription } from "../domain/worker.js";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront, resultPoints } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { statusText } from "./style.js";

/** The tree follows selection; the inspector scrolls independently. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: { worker: Worker; depth: number }[];
  index: number;
  collapsed: ReadonlySet<string>;
  width: number;
  height: number;
  scroll: number;
  theme?: Theme;
}): { lines: string[]; scroll: number } {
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
  const tree = rows.flatMap(({ worker: w, depth }, i) => {
    const indent = "  ".repeat(Math.min(depth, 8));
    const label =
      (i === index ? "› " : "  ") +
      indent +
      (collapsed.has(w.worker_id) ? "⊞ " : "├ ") +
      paint(i === index ? "accent" : "text", w.worker_id) +
      " · " +
      (options.theme ? statusText(options.theme, status(w)) : status(w)) +
      (pf.has(w.worker_id) ? paint("success", " · PF") : "") +
      " · " +
      workerDescription(w);
    return [
      label,
      ...(wide
        ? workerMetricSummary(w, task).map((line) => "    " + indent + line)
        : []),
    ];
  });
  tree.unshift(
    (worker ? "  " : "› ") +
      paint("accent", "Baseline") +
      " · " +
      snapshot.research.baseline.commit.slice(0, 12) +
      (pf.has("baseline") ? paint("success", " · PF") : ""),
    ...(wide
      ? workerMetricSummary(
          { result: snapshot.research.baseline.result },
          task,
        ).map((line) => "    " + line)
      : []),
  );
  const listHeight = wide ? height - 1 : Math.min(3, Math.max(1, height - 10));
  const selectedLine = (index + 1) * (wide ? 3 : 1);
  const start = Math.max(
    0,
    Math.min(
      tree.length - listHeight,
      selectedLine - Math.floor(listHeight / 2),
    ),
  );
  const list =
    !wide && height < 6
      ? []
      : [
          (worker ? "Workers " + (index + 1) + "/" + rows.length : "Baseline") +
            " · ↑↓ select",
          ...tree
            .slice(start, start + listHeight)
            .map((line) => truncateToWidth(line, listWidth)),
        ];
  const details = new Text(
    (worker
      ? [
          paint("accent", worker.worker_id) +
            " · " +
            (options.theme
              ? statusText(options.theme, status(worker))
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
  const gap = !wide && list.length ? [""] : [];
  const detailHeight = Math.max(
    1,
    (wide ? height : height - list.length - gap.length) - 1,
  );
  const scroll = Math.max(
    0,
    Math.min(options.scroll, details.length - detailHeight),
  );
  const right = details.slice(scroll, scroll + detailHeight);
  right.push(
    truncateToWidth(
      "Details " +
        (scroll + 1) +
        "–" +
        Math.min(details.length, scroll + detailHeight) +
        "/" +
        details.length +
        " · PgUp/PgDn",
      detailWidth,
    ),
  );
  if (!wide) return { lines: [...list, ...gap, ...right], scroll };
  return {
    scroll,
    lines: Array.from(
      { length: Math.max(list.length, right.length) },
      (_, i) => {
        const left = truncateToWidth(list[i] ?? "", listWidth);
        return (
          left +
          " ".repeat(Math.max(0, listWidth - visibleWidth(left))) +
          " │ " +
          (right[i] ?? "")
        );
      },
    ),
  };
}

import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Snapshot, Worker } from "../protocol/index.js";
import { paretoFront } from "../domain/frontier.js";
import { workerMetrics, workerMetricSummary } from "./metrics.js";

/** The tree follows selection; the inspector scrolls independently. */
export function populationView(options: {
  snapshot: Snapshot;
  rows: { worker: Worker; depth: number }[];
  index: number;
  collapsed: ReadonlySet<string>;
  width: number;
  height: number;
  scroll: number;
}): { lines: string[]; scroll: number } {
  const { snapshot, rows, index, collapsed, width, height } = options;
  const worker = rows[index]?.worker;
  if (!worker)
    return {
      lines: [
        "seed · " + snapshot.research.task.base_commit.slice(0, 12),
        "No matching Workers.",
      ],
      scroll: 0,
    };
  const task = snapshot.research.task;
  const pf = new Set(
    paretoFront(snapshot.workers, task.primary).map((w) => w.worker_id),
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
      w.worker_id +
      " · " +
      w.status +
      (pf.has(w.worker_id) ? " · PF" : "") +
      " · " +
      w.assignment_title;
    return [
      label,
      ...(wide
        ? workerMetricSummary(w, task).map((line) => "    " + indent + line)
        : []),
    ];
  });
  const listHeight = wide ? height - 1 : Math.min(3, Math.max(1, height - 10));
  const selectedLine = index * (wide ? 3 : 1);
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
          "Workers " + (index + 1) + "/" + rows.length + " · ↑↓ select",
          ...tree
            .slice(start, start + listHeight)
            .map((line) => truncateToWidth(line, listWidth)),
        ];
  const details = new Text(
    [
      worker.worker_id +
        " · " +
        worker.status +
        (pf.has(worker.worker_id) ? " · PF" : ""),
      ...workerMetrics(worker, task, detailWidth),
      "",
      "Code",
      "Parent: " + (worker.parent_worker_id ?? "seed"),
      "Branch: " + worker.branch,
      "Worktree: " + worker.worktree,
      "Commit: " +
        (worker.final_commit ?? worker.candidate_commit ?? "Not committed"),
      "",
      "Assignment: " + worker.assignment_title,
      worker.assignment,
      ...(worker.error ? ["Error: " + worker.error] : []),
    ].join("\n"),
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

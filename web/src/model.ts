import {
  validWorkers,
  resultPoints,
  type ResultPoint,
} from "../../src/domain/frontier";
export {
  validWorkers,
  resultPoints,
  type ResultPoint,
  paretoFront as frontier,
} from "../../src/domain/frontier";
import {
  TERMINAL_WORKERS,
  type Objective,
  type Snapshot,
  type Worker,
} from "../../src/protocol";
export const terminal = TERMINAL_WORKERS;
export function completed(
  workers: Worker[],
  objectives: Objective[],
): Worker[] {
  // Stable display order for completions sharing a timestamp.
  return validWorkers(workers, objectives).sort(
    (a, b) =>
      a.finished_at! - b.finished_at! || a.worker_id.localeCompare(b.worker_id),
  );
}
export function bounds(
  workers: (Worker | ResultPoint)[],
  objectives: Objective[],
): Record<string, [number, number]> {
  return Object.fromEntries(
    objectives.map((o) => {
      const v = workers
        .filter((point) =>
          "status" in point
            ? validWorkers([point], objectives).length > 0
            : objectives.every((o) =>
                Number.isFinite(point.result.primary[o.key]),
              ),
        )
        .map((w) => w.result!.primary[o.key]!);
      return [o.key, v.length ? [Math.min(...v), Math.max(...v)] : [0, 1]];
    }),
  );
}
export function normalize(
  value: number,
  range: [number, number],
  direction: "min" | "max",
) {
  const span = range[1] - range[0];
  const raw =
    range[0] === range[1]
      ? value === range[0]
        ? 0.5
        : value < range[0]
          ? -1
          : 2
      : Number.isFinite(span)
        ? (value - range[0]) / span
        : (value / 2 - range[0] / 2) / (range[1] / 2 - range[0] / 2);
  return direction === "max" ? raw : 1 - raw;
}
export function ancestors(id: string, workers: Worker[]): Set<string> {
  const lookup = new Map(workers.map((w) => [w.worker_id, w]));
  const result = new Set<string>();
  let current: string | null = id;
  while (current && !result.has(current)) {
    result.add(current);
    current = lookup.get(current)?.parent_worker_id ?? null;
  }
  return result;
}
export function treePositions(
  workers: Worker[],
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>([
    ["baseline", { x: 0, y: 0 }],
  ]);
  const depths = new Map<string, number>([["baseline", 0]]);
  const lanes = new Map<number, number>();
  const pending = [...workers].sort(
    (a, b) =>
      a.created_at - b.created_at || a.worker_id.localeCompare(b.worker_id),
  );
  for (let pass = 0; pending.length && pass <= workers.length; pass++) {
    for (let i = 0; i < pending.length; i++) {
      const w = pending[i]!;
      const p = w.parent_worker_id ?? "baseline";
      if (!depths.has(p)) continue;
      const depth = depths.get(p)! + 1;
      const lane = lanes.get(depth) ?? 0;
      depths.set(w.worker_id, depth);
      lanes.set(depth, lane + 1);
      positions.set(w.worker_id, { x: depth * 290, y: lane * 154 });
      pending.splice(i--, 1);
    }
  }
  return positions;
}
export function countDescendants(id: string, workers: Worker[]): number {
  const children = new Map<string, string[]>();
  for (const w of workers) {
    const p = w.parent_worker_id ?? "baseline";
    children.set(p, [...(children.get(p) ?? []), w.worker_id]);
  }
  const seen = new Set<string>();
  const queue = [...(children.get(id) ?? [])];
  for (const child of queue) {
    if (seen.has(child)) continue;
    seen.add(child);
    queue.push(...(children.get(child) ?? []));
  }
  return seen.size;
}
export function display(value: unknown): string {
  if (value === undefined) return "Not measured";
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60
    ? s + "s"
    : s < 3600
      ? Math.floor(s / 60) + "m " + (s % 60) + "s"
      : Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
}
export function sessionText(
  entries: unknown[],
): { role: string; text: string; id: string }[] {
  return entries.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    const m = (
      e.message && typeof e.message === "object" ? e.message : e
    ) as Record<string, unknown>;
    const role =
      typeof m.role === "string"
        ? m.role
        : typeof e.type === "string"
          ? e.type
          : "entry";
    const content = m.content ?? m.summary ?? e.summary;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content))
      text = content
        .map((part) => {
          if (typeof part === "string") return part;
          if (!part || typeof part !== "object") return "";
          const p = part as Record<string, unknown>;
          if (p.type === "toolCall")
            return String(p.name) + "\n" + JSON.stringify(p.arguments, null, 2);
          if (p.type === "thinking" && typeof p.thinking === "string")
            return "Thinking:\n" + p.thinking;
          if (p.type === "image") return "[Image attachment]";
          return typeof p.text === "string" ? p.text : "";
        })
        .filter(Boolean)
        .join("\n");
    return text ? [{ role, text, id: String(e.id ?? index) }] : [];
  });
}
export function hasSnapshot(value: unknown): value is Snapshot {
  return (
    !!value &&
    typeof value === "object" &&
    "research" in value &&
    "as_of_seq" in value &&
    Array.isArray((value as Snapshot).workers)
  );
}

export interface RangeFrame {
  seq: number;
  ranges: Record<string, [number, number]>;
}
export function rangesAt(
  snapshot: Snapshot,
  frozen: RangeFrame | null,
): RangeFrame {
  if (frozen && snapshot.as_of_seq >= frozen.seq) return frozen;
  return {
    seq: snapshot.as_of_seq,
    ranges: bounds(resultPoints(snapshot), snapshot.task.primary),
  };
}

export function compactNumber(value: number, precision = 6): string {
  return Number.isFinite(value)
    ? String(Number(value.toPrecision(precision)))
    : String(value);
}

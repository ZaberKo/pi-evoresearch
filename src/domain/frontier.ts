import type {
  Objective,
  Worker,
  Snapshot,
  ExperimentResult,
} from "../protocol/index.js";

function hasCompletedResult(
  worker: Worker,
): worker is Worker & { result: ExperimentResult } {
  return (
    worker.status === "completed" &&
    Number.isFinite(worker.finished_at) &&
    Boolean(worker.result)
  );
}

export function validWorkers(
  workers: Worker[],
  objectives: Objective[],
): Worker[] {
  if (!objectives.length) return [];
  return workers.filter(
    (worker) =>
      hasCompletedResult(worker) &&
      objectives.every((o) => Number.isFinite(worker.result.primary[o.key])),
  );
}

/** A measured baseline and a completed Worker share ranking data, not lifecycle state. */
export interface ResultPoint {
  id: string;
  source: "baseline" | "worker";
  worker_id: string | null;
  result: ExperimentResult;
  commit: string | null;
  report_path: string | null;
  accepted_at: number;
}

export function resultPoints(
  snapshot: Pick<Snapshot, "research" | "workers" | "task">,
): ResultPoint[] {
  const { research, workers } = snapshot;
  const baseline = research.baseline;
  return [
    {
      id: "baseline",
      source: "baseline",
      worker_id: null,
      result: baseline.result,
      commit: baseline.commit,
      report_path: null,
      accepted_at: research.created_at,
    },
    ...validWorkers(workers, snapshot.task.primary)
      .sort(
        (a, b) =>
          a.finished_at! - b.finished_at! ||
          a.worker_id.localeCompare(b.worker_id),
      )
      .map((worker): ResultPoint => ({
        id: worker.worker_id,
        source: "worker",
        worker_id: worker.worker_id,
        result: worker.result!,
        commit: worker.final_commit,
        report_path: worker.report?.file_path ?? null,
        accepted_at: worker.finished_at ?? worker.created_at,
      })),
  ];
}

export function paretoFront<T extends Worker | ResultPoint>(
  points: T[],
  objectives: Objective[],
): T[] {
  return nonDominated(
    points.filter((point) => !("status" in point) || hasCompletedResult(point)),
    objectives,
    (point, objective) => point.result?.primary[objective.key],
  );
}

/** Compare complete measurements once the caller has chosen the points and metrics. */
export function nonDominated<T, M extends { direction?: "min" | "max" }>(
  points: T[],
  metrics: M[],
  measure: (point: T, metric: M) => number | undefined,
): T[] {
  if (!metrics.length || metrics.some((metric) => !metric.direction)) return [];
  const measured = points.flatMap((point) => {
    const values = metrics.map((metric) => measure(point, metric));
    return values.every((value): value is number => Number.isFinite(value))
      ? [{ point, values }]
      : [];
  });
  if (metrics.length === 1) {
    const direction = metrics[0]!.direction === "min" ? 1 : -1;
    let best = Infinity;
    for (const { values } of measured)
      best = Math.min(best, direction * values[0]!);
    return measured
      .filter(({ values }) => direction * values[0]! === best)
      .map(({ point }) => point);
  }
  if (metrics.length === 2) {
    const first = metrics[0]!.direction === "min" ? 1 : -1;
    const second = metrics[1]!.direction === "min" ? 1 : -1;
    const sorted = [...measured].sort(
      (a, b) =>
        first * (a.values[0]! - b.values[0]!) ||
        second * (a.values[1]! - b.values[1]!),
    );
    // With the first objective in preference order, a new point survives
    // only if it improves the second objective or ties both objectives.
    let bestSecond = Infinity;
    let bestFirst: number | undefined;
    const frontier = new Set<(typeof measured)[number]>();
    for (const entry of sorted) {
      const a = entry.values[0]!;
      const b = second * entry.values[1]!;
      if (b < bestSecond) {
        bestSecond = b;
        bestFirst = a;
      }
      if (a === bestFirst && b === bestSecond) frontier.add(entry);
    }
    return measured
      .filter((entry) => frontier.has(entry))
      .map(({ point }) => point);
  }

  return measured
    .filter(
      (candidate) =>
        !measured.some((other) => {
          if (other === candidate) return false;
          let better = false;
          for (let index = 0; index < metrics.length; index++) {
            const a = other.values[index]!;
            const b = candidate.values[index]!;
            if (metrics[index]!.direction === "min" ? a > b : a < b)
              return false;
            if (a !== b) better = true;
          }
          return better;
        }),
    )
    .map(({ point }) => point);
}

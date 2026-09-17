import type {
  Objective,
  Worker,
  Snapshot,
  Metrics,
} from "../protocol/index.js";

export function validWorkers(
  workers: Worker[],
  objectives: Objective[],
): Worker[] {
  if (!objectives.length) return [];
  return workers.filter(
    (worker) =>
      worker.status === "completed" &&
      Number.isSafeInteger(worker.completed_seq) &&
      worker.completed_seq! > 0 &&
      worker.metrics &&
      objectives.every((o) => Number.isFinite(worker.metrics!.primary[o.key])),
  );
}

/** A measured baseline and a completed Worker share ranking data, not lifecycle state. */
export interface ResultPoint {
  id: string;
  source: "baseline" | "worker";
  worker_id: string | null;
  metrics: Metrics;
  commit: string | null;
  report_path: string | null;
  accepted_at: number;
  accepted_seq: number;
}

export function resultPoints(snapshot: Snapshot): ResultPoint[] {
  const { research, workers } = snapshot;
  const baseline = research.baseline;
  return [
    {
      id: "baseline",
      source: "baseline",
      worker_id: null,
      metrics: baseline.metrics,
      commit: baseline.commit,
      report_path: baseline.report_path,
      accepted_at: research.created_at,
      accepted_seq: 1,
    },
    ...validWorkers(workers, research.task.primary)
      .sort(
        (a, b) =>
          a.completed_seq! - b.completed_seq! ||
          a.worker_id.localeCompare(b.worker_id),
      )
      .map(
        (worker): ResultPoint => ({
          id: worker.worker_id,
          source: "worker",
          worker_id: worker.worker_id,
          metrics: worker.metrics!,
          commit: worker.final_commit,
          report_path: worker.report_path
            ? worker.worktree + "/" + worker.report_path
            : null,
          accepted_at: worker.completed_at ?? worker.created_at,
          accepted_seq: worker.completed_seq!,
        }),
      ),
  ];
}

export function paretoFront<T extends Worker | ResultPoint>(
  points: T[],
  objectives: Objective[],
): T[] {
  if (!objectives.length) return [];
  const eligible = points.filter((point) =>
    "status" in point
      ? validWorkers([point], objectives).length > 0
      : objectives.every((o) => Number.isFinite(point.metrics.primary[o.key])),
  );
  return eligible.filter(
    (candidate) =>
      !eligible.some((other) => {
        if (other === candidate) return false;
        let better = false;
        for (const objective of objectives) {
          const a = other.metrics!.primary[objective.key]!;
          const b = candidate.metrics!.primary[objective.key]!;
          if (objective.direction === "min" ? a > b : a < b) return false;
          if (a !== b) better = true;
        }
        return better;
      }),
  );
}
import type {
  Objective,
  Worker,
  Snapshot,
  ExperimentResult,
} from "../protocol/index.js";

export function validWorkers(
  workers: Worker[],
  objectives: Objective[],
): Worker[] {
  if (!objectives.length) return [];
  return workers.filter(
    (worker) =>
      worker.status === "completed" &&
      typeof worker.finished_at === "number" &&
      Number.isFinite(worker.finished_at) &&
      worker.result &&
      objectives.every((o) => Number.isFinite(worker.result!.primary[o.key])),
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

export function resultPoints(snapshot: Snapshot): ResultPoint[] {
  const { research, workers } = snapshot;
  const baseline = research.baseline;
  return [
    {
      id: "baseline",
      source: "baseline",
      worker_id: null,
      result: baseline.result,
      commit: baseline.commit,
      report_path: baseline.report_path,
      accepted_at: research.created_at,
    },
    ...validWorkers(workers, snapshot.task.primary)
      .sort(
        (a, b) =>
          a.finished_at! - b.finished_at! ||
          a.worker_id.localeCompare(b.worker_id),
      )
      .map(
        (worker): ResultPoint => ({
          id: worker.worker_id,
          source: "worker",
          worker_id: worker.worker_id,
          result: worker.result!,
          commit: worker.final_commit,
          report_path: worker.report?.file_path ?? null,
          accepted_at: worker.finished_at ?? worker.created_at,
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
      : objectives.every((o) => Number.isFinite(point.result.primary[o.key])),
  );
  return eligible.filter(
    (candidate) =>
      !eligible.some((other) => {
        if (other === candidate) return false;
        let better = false;
        for (const objective of objectives) {
          const a = other.result!.primary[objective.key]!;
          const b = candidate.result!.primary[objective.key]!;
          if (objective.direction === "min" ? a > b : a < b) return false;
          if (a !== b) better = true;
        }
        return better;
      }),
  );
}

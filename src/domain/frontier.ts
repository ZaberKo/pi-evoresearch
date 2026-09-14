import type { Objective, Worker } from "../protocol/index.js";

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

export function paretoFront(
  workers: Worker[],
  objectives: Objective[],
): Worker[] {
  const eligible = validWorkers(workers, objectives);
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
/** Exact dominated volume for minimization objectives and a fixed reference.
 * Outside-reference points contribute no volume; malformed input is rejected.
 */
export function hypervolume(
  points: number[][],
  reference: number[],
): number | null {
  if (reference.length !== 2 && reference.length !== 3) return null;
  if (
    !reference.every(Number.isFinite) ||
    points.some(
      (p) => p.length !== reference.length || !p.every(Number.isFinite),
    )
  )
    throw new Error(
      "Hypervolume requires finite, equally dimensioned points and reference",
    );
  const inside = points.filter((p) => p.every((v, i) => v < reference[i]!));
  const union = (ps: number[][], ref: number[]): number => {
    if (!ps.length) return 0;
    if (ref.length === 1)
      return Math.max(
        0,
        ref[0]! - ps.reduce((lowest, p) => Math.min(lowest, p[0]!), Infinity),
      );
    const cuts = [...new Set(ps.map((p) => p[0]!))].sort((a, b) => a - b);
    cuts.push(ref[0]!);
    let volume = 0;
    for (let i = 0; i < cuts.length - 1; i++) {
      const lower = cuts[i]!,
        upper = cuts[i + 1]!;
      const active = ps.filter((p) => p[0]! <= lower).map((p) => p.slice(1));
      volume += (upper - lower) * union(active, ref.slice(1));
    }
    return volume;
  };
  const result = union(inside, reference);
  if (!Number.isFinite(result))
    throw new Error("Hypervolume exceeds numerical range");
  return result;
}

import { deliveryFile } from "./worker.js";
import type {
  Objective,
  Worker,
  Snapshot,
  ExperimentResult,
} from "../protocol/index.js";

type MeasurementSource = Pick<Worker, "status" | "finished_at" | "result">;
type FrontierWorker = MeasurementSource &
  Pick<Worker, "worker_id" | "branch" | "final_commit"> & {
    report: Worker["report"] | boolean;
  };

function hasCompletedResult<T extends MeasurementSource>(
  worker: T,
): worker is T & { result: ExperimentResult; finished_at: number } {
  return (
    worker.status === "completed" &&
    Number.isFinite(worker.finished_at) &&
    Boolean(worker.result)
  );
}

export function validWorkers<T extends MeasurementSource>(
  workers: T[],
  objectives: Objective[],
): T[] {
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
  snapshot: Pick<Snapshot, "research" | "task"> & { workers: FrontierWorker[] },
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
        report_path: worker.report ? deliveryFile(worker, "report.md") : null,
        accepted_at: worker.finished_at!,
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

type Measurement = { values: number[]; index: number };

function compareValues(a: Measurement, b: Measurement) {
  for (let i = 0; i < a.values.length; i++) {
    const order = a.values[i]! - b.values[i]!;
    if (order) return order;
  }
  return 0;
}

function dominatesEarlier(a: Measurement, b: Measurement) {
  // Lexicographic order already establishes that the first value is no worse.
  for (let i = 1; i < b.values.length; i++) {
    if (a.values[i]! > b.values[i]!) return false;
  }
  return true;
}

function sweepTwo(sorted: Measurement[], accepted: Uint8Array) {
  let best = Infinity;
  let first: number | undefined;
  for (const {
    values: [x, y],
    index,
  } of sorted) {
    if (y! < best) {
      best = y!;
      first = x;
    }
    if (x === first && y === best) accepted[index] = 1;
  }
}

function sweepThree(sorted: Measurement[], accepted: Uint8Array) {
  const orderedY = [...new Set(sorted.map(({ values }) => values[1]!))].sort(
    (a, b) => a - b,
  );
  const ranks = new Map(orderedY.map((value, i) => [value, i + 1]));
  const minZ = new Float64Array(ranks.size + 1).fill(Infinity);
  let previous: Measurement | undefined;
  for (const entry of sorted) {
    if (previous && compareValues(previous, entry) === 0) {
      accepted[entry.index] = accepted[previous.index]!;
      continue;
    }
    previous = entry;
    const y = ranks.get(entry.values[1]!)!;
    const z = entry.values[2]!;
    // Fenwick tree of prefix minima: only earlier distinct tuples with y <=
    // this y can dominate, and only if their best z is no worse.
    let best = Infinity;
    for (let i = y; i > 0; i -= i & -i) best = Math.min(best, minZ[i]!);
    if (best <= z) continue;
    accepted[entry.index] = 1;
    for (let i = y; i < minZ.length; i += i & -i) {
      if (minZ[i]! <= z) break;
      minZ[i] = z;
    }
  }
}

function sweepFour(sorted: Measurement[], accepted: Uint8Array) {
  const unique: Measurement[] = [];
  for (const entry of sorted) {
    const previous = unique.at(-1);
    if (!previous || compareValues(previous, entry)) unique.push(entry);
  }
  const zs = [...new Set(unique.map(({ values }) => values[2]!))].sort(
    (a, b) => a - b,
  );
  const ranks = new Map(zs.map((z, i) => [z, i + 1]));
  const zRank = unique.map(({ values }) => ranks.get(values[2]!)!);
  const order = Array.from(unique.keys());
  const scratch = new Int32Array(unique.length);
  const dominated = new Uint8Array(unique.length);
  const minW = new Float64Array(zs.length + 1);
  const generation = new Uint32Array(zs.length + 1);
  let pass = 0;
  const y = (i: number) => unique[i]!.values[1]!;

  // Split the lexicographic order, then detect cross-half dominators in y
  // order. At each merge the Fenwick tree indexes z and stores minimal w.
  function split(start: number, end: number) {
    if (end - start <= 16) {
      for (let i = start; i < end; i++) {
        for (let j = start; j < i; j++) {
          if (dominatesEarlier(unique[j]!, unique[i]!)) {
            dominated[i] = 1;
            break;
          }
        }
        let j = i;
        while (j > start && y(order[j - 1]!) > y(i)) {
          order[j] = order[j - 1]!;
          j--;
        }
        order[j] = i;
      }
      return;
    }
    const middle = (start + end) >>> 1;
    split(start, middle);
    split(middle, end);
    pass++;
    let left = start,
      right = middle,
      out = start;
    while (right < end) {
      const candidate = order[right]!;
      if (left < middle && y(order[left]!) <= y(candidate)) {
        const earlier = order[left++]!;
        const w = unique[earlier]!.values[3]!;
        for (let i = zRank[earlier]!; i < minW.length; i += i & -i) {
          if (generation[i] === pass && minW[i]! <= w) break;
          generation[i] = pass;
          minW[i] = w;
        }
        scratch[out++] = earlier;
      } else {
        if (!dominated[candidate]) {
          const w = unique[candidate]!.values[3]!;
          for (let i = zRank[candidate]!; i > 0; i -= i & -i) {
            if (generation[i] === pass && minW[i]! <= w) {
              dominated[candidate] = 1;
              break;
            }
          }
        }
        scratch[out++] = candidate;
        right++;
      }
    }
    while (left < middle) scratch[out++] = order[left++]!;
    for (let i = start; i < end; i++) order[i] = scratch[i]!;
  }
  split(0, unique.length);
  let group = -1;
  for (const entry of sorted) {
    if (entry === unique[group + 1]) group++;
    accepted[entry.index] = Number(!dominated[group]);
  }
}

function filterWithBitsets(
  sorted: Measurement[],
  accepted: Uint8Array,
  start: number,
) {
  const words = Math.ceil(sorted.length / 32);
  const dimensions = sorted[0]!.values.length - 1;
  // Coarse rank buckets limit the prefix table size. The exact test below
  // discards points included only because they share the last bucket.
  const bucketSize = Math.max(
    64,
    Math.ceil((sorted.length * words * dimensions) / 2 ** 20),
  );
  const buckets = Math.ceil(sorted.length / bucketSize);
  const prefixes = Array.from({ length: dimensions }, (_, d) => {
    const axis = d + 1;
    const order = sorted.map((entry, i) => ({ value: entry.values[axis]!, i }));
    order.sort((a, b) => a.value - b.value);
    const masks = new Uint32Array(buckets * words);
    const ends: number[] = [];
    for (let i = 0; i < order.length; i++) {
      const bucket = Math.floor(i / bucketSize);
      const offset = bucket * words;
      if (bucket && i % bucketSize === 0)
        masks.copyWithin(offset, offset - words, offset);
      const index = order[i]!.i;
      const word = offset + (index >>> 5);
      masks[word] = masks[word]! | (1 << (index & 31));
      ends[bucket] = order[i]!.value;
    }
    return { masks, ends };
  });

  const offsets = new Uint32Array(dimensions);
  for (let order = start; order < sorted.length; order++) {
    const entry = sorted[order]!;
    const previous = sorted[order - 1];
    if (previous && compareValues(previous, entry) === 0) {
      accepted[entry.index] = accepted[previous.index]!;
      continue;
    }
    for (let d = 0; d < dimensions; d++) {
      const { ends } = prefixes[d]!;
      const value = entry.values[d + 1]!;
      let lo = 0,
        hi = ends.length - 1;
      // Use the first bucket ending strictly above the value to include all ties.
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ends[mid]! <= value) lo = mid + 1;
        else hi = mid;
      }
      offsets[d] = lo * words;
    }
    const last = order >>> 5;
    let dominated = false;
    for (let i = 0; i <= last && !dominated; i++) {
      let common = prefixes[0]!.masks[offsets[0]! + i]!;
      for (let d = 1; d < dimensions && common; d++)
        common &= prefixes[d]!.masks[offsets[d]! + i]!;
      // Only lexicographically earlier candidates can dominate this tuple.
      if (i === last) common &= (1 << (order & 31)) - 1;
      while (common) {
        const candidate = i * 32 + 31 - Math.clz32(common & -common);
        if (dominatesEarlier(sorted[candidate]!, entry)) {
          dominated = true;
          break;
        }
        common &= common - 1;
      }
    }
    accepted[entry.index] = Number(!dominated);
  }
}

function scanFrontier(
  sorted: Measurement[],
  accepted: Uint8Array,
  dimensions: number,
) {
  // Small fronts are cheaper to scan. Bound the work before switching to an
  // index, since nearly every result can be nondominated on some datasets.
  const scanBudget = sorted.length * 64;
  const survivors: Measurement[] = [];
  let comparisons = 0;
  let previous: Measurement | undefined;
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    if (previous && compareValues(previous, entry) === 0) {
      accepted[entry.index] = accepted[previous.index]!;
      continue;
    }
    if (comparisons >= scanBudget) {
      if (dimensions === 3) sweepThree(sorted, accepted);
      else if (dimensions === 4) sweepFour(sorted, accepted);
      else filterWithBitsets(sorted, accepted, i);
      return;
    }
    previous = entry;
    let j = 0;
    while (j < survivors.length && !dominatesEarlier(survivors[j]!, entry)) j++;
    comparisons += j + 1;
    if (j === survivors.length) {
      survivors.push(entry);
      accepted[entry.index] = 1;
    }
  }
}

/** Compare complete measurements once the caller has chosen the points and metrics. */
export function nonDominated<T, M extends { direction?: "min" | "max" }>(
  points: T[],
  metrics: M[],
  measure: (point: T, metric: M) => number | undefined,
): T[] {
  if (!metrics.length || metrics.some((metric) => !metric.direction)) return [];
  if (metrics.length === 1) {
    const metric = metrics[0]!;
    const direction = metric.direction === "min" ? 1 : -1;
    let best = Infinity;
    const frontier: T[] = [];
    for (let index = 0; index < points.length; index++) {
      if (!(index in points)) continue;
      const point = points[index]!;
      const value = measure(point, metric);
      if (value === undefined || !Number.isFinite(value)) continue;
      const cost = direction * value;
      if (cost < best) {
        best = cost;
        frontier.length = 0;
      }
      if (cost === best) frontier.push(point);
    }
    return frontier;
  }

  // Convert all objectives to minimization before sorting and indexing.
  const directions = metrics.map((metric) =>
    metric.direction === "min" ? 1 : -1,
  );
  const sorted: Measurement[] = [];
  for (let index = 0; index < points.length; index++) {
    if (!(index in points)) continue;
    const point = points[index]!;
    const values: number[] = [];
    for (let i = 0; i < metrics.length; i++) {
      const value = measure(point, metrics[i]!);
      if (value === undefined || !Number.isFinite(value)) break;
      values.push(value * directions[i]!);
    }
    if (values.length === metrics.length) sorted.push({ values, index });
  }
  sorted.sort(compareValues);
  const accepted = new Uint8Array(points.length);
  if (metrics.length === 2) sweepTwo(sorted, accepted);
  else scanFrontier(sorted, accepted, metrics.length);
  return points.filter((_, i) => accepted[i]);
}

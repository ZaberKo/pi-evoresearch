import type { Metrics, WorkerStatus } from "../protocol/index.js";

interface FixtureWorker {
  description: string;
  status: WorkerStatus;
  /** Index of an earlier completed Worker; omitted proposals start from baseline. */
  parent?: number;
  primary?: Metrics["primary"];
  note: string;
}

export function fixtureRandom(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Return reproducible proposal intervals in milliseconds. */
export function fixtureWorkerIntervals(
  count: number,
  minSeconds: number,
  maxSeconds: number,
): number[] {
  const random = fixtureRandom(0x4d595df4);
  return Array.from(
    { length: count },
    () =>
      1000 *
      (minSeconds + Math.floor(random() * (maxSeconds - minSeconds + 1))),
  );
}

/** Explicit proposals make each row recognisable across Agents and Population. */
export const fixtureWorkers: readonly FixtureWorker[] = [
  {
    description: "Reduce attention heads",
    status: "completed",
    primary: { accuracy: 0.82, latency_ms: 31, memory_mb: 460 },
    note: "Two successful repeats after a checkpoint-loading failure.",
  },
  {
    description: "Narrow the feed-forward layers",
    status: "completed",
    primary: { accuracy: 0.79, latency_ms: 24, memory_mb: 390 },
    note: "Lower memory and latency with a small accuracy trade-off.",
  },
  {
    description: "Share input and output embedding weights",
    status: "completed",
    primary: { accuracy: 0.81, latency_ms: 48, memory_mb: 320 },
    note: "Memory improves while inference time stays close to baseline.",
  },
  {
    description: "Fuse normalization with the residual addition",
    status: "completed",
    parent: 0,
    primary: { accuracy: 0.82, latency_ms: 26, memory_mb: 450 },
    note: "Retains the parent accuracy with fewer kernel launches.",
  },
  {
    description: "Quantize projection weights to eight bits",
    status: "completed",
    parent: 1,
    primary: { accuracy: 0.77, latency_ms: 21, memory_mb: 260 },
    note: "Smallest measured memory footprint; accuracy decreases.",
  },
  {
    description: "Distill the shared-embedding model",
    status: "completed",
    parent: 2,
    primary: { accuracy: 0.87, latency_ms: 47, memory_mb: 330 },
    note: "Recovers accuracy without undoing the shared embeddings.",
  },
  {
    description: "Use a fixed-shape compiled inference graph",
    status: "completed",
    parent: 3,
    primary: { accuracy: 0.82, latency_ms: 18, memory_mb: 520 },
    note: "Faster inference uses additional graph workspace.",
  },
  {
    description: "Prune the least active residual channels",
    status: "completed",
    parent: 1,
    primary: { accuracy: 0.75, latency_ms: 19, memory_mb: 340 },
    note: "The aggressive pruning schedule loses accuracy.",
  },
  {
    description: "Recover accuracy with a longer warmup",
    status: "completed",
    parent: 7,
    primary: { accuracy: 0.8, latency_ms: 19, memory_mb: 340 },
    note: "Training changes recover accuracy at the same inference cost.",
  },
  {
    description: "Replace the attention softmax approximation",
    status: "completed",
    parent: 0,
    primary: { accuracy: 0.8, latency_ms: 34, memory_mb: 470 },
    note: "This completed experiment regresses against its parent.",
  },
  {
    description: "Calibrate the quantized projections",
    status: "completed",
    parent: 4,
    primary: { accuracy: 0.83, latency_ms: 22, memory_mb: 270 },
    note: "Calibration improves the accuracy of the quantized model.",
  },
  {
    description: "Increase teacher temperature during distillation",
    status: "completed",
    parent: 5,
    primary: { accuracy: 0.89, latency_ms: 47, memory_mb: 330 },
    note: "Highest accuracy so far, with a slower inference trade-off.",
  },
  {
    description: "Reuse the compiled graph input buffers",
    status: "completed",
    parent: 6,
    primary: { accuracy: 0.82, latency_ms: 17, memory_mb: 480 },
    note: "Avoids an input allocation on each inference.",
  },
  {
    description: "Combine calibration with gradual channel pruning",
    status: "completed",
    parent: 10,
    primary: { accuracy: 0.84, latency_ms: 20, memory_mb: 250 },
    note: "Combines two earlier directions while keeping validation fixed.",
  },
  {
    description: "Benchmark the low-memory attention kernel",
    status: "failed",
    parent: 3,
    note: "Evaluation succeeded, but the Worker exited before submitting its report.",
  },
  {
    description: "Test an alternative positional encoding",
    status: "abandoned",
    note: "Stopped investigation after finding an incompatible sequence-length assumption.",
  },
  {
    description: "Explore mixed precision in the first projection",
    status: "cancelled",
    parent: 4,
    note: "The Researcher cancelled this direction after reviewing calibration results.",
  },
  {
    description: "Measure a larger static inference batch",
    status: "interrupted",
    parent: 6,
    note: "The Worker was interrupted during an earlier Supervisor run.",
  },
  {
    description:
      "Implement grouped projection kernels for variable sequence lengths",
    status: "running",
    parent: 13,
    note: "Implement the grouped kernels before requesting the first review.",
  },
  {
    description: "Review padding-aware attention masks",
    status: "reviewing",
    parent: 0,
    note: "Second review checks the mask fix requested in the first round.",
  },
  {
    description: "Evaluate adaptive activation clipping",
    status: "evaluating",
    parent: 10,
    note: "The implementation is approved and its first experiment is running.",
  },
  {
    description: "Tune the compiled graph workspace",
    status: "api_error",
    parent: 12,
    note: "A successful experiment is saved; an API quota error blocked the next reply.",
  },
];

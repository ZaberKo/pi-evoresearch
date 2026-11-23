import {
  TERMINAL_WORKERS,
  type Metrics,
  type WorkerStatus,
} from "../protocol/index.js";
import {
  fixtureDuration,
  fixtureRandom,
  type FixtureInterval,
} from "./fixture-timeline.js";

interface FixtureWorker {
  description: string;
  status: WorkerStatus;
  /** Key of an earlier completed Worker; omitted proposals start from baseline. */
  parent?: string;
  primary?: Metrics["primary"];
  check: string;
  note: string;
  reviewChanges?: string[];
  firstRunError?: string;
  repeats?: boolean;
  compact?: boolean;
}

export const demoConcurrency = 4;

/** Explicit proposals make each row recognisable across Agents and Population. */
const savedWorkers: Record<string, FixtureWorker> = {
  fewerHeads: {
    description: "Reduce attention heads",
    status: "completed",
    primary: { accuracy: 0.7095, latency_ms: 31, memory_mb: 460 },
    check:
      "Keep the output width and validation split fixed while reducing the attention head count.",
    note: "Two successful repeats after a checkpoint-loading failure.",
    reviewChanges: [
      "Keep the baseline validation split in the evaluation script.",
    ],
    firstRunError: "Checkpoint could not be loaded.",
    repeats: true,
  },
  narrowFeedForward: {
    description: "Narrow the feed-forward layers",
    status: "completed",
    primary: { accuracy: 0.6858, latency_ms: 41.6, memory_mb: 438 },
    check:
      "Change the hidden width only and keep the residual connections the same size.",
    note: "Lower memory and latency with a small accuracy trade-off.",
  },
  shareEmbeddings: {
    description: "Share input and output embedding weights",
    status: "completed",
    primary: { accuracy: 0.6994, latency_ms: 48, memory_mb: 387 },
    check:
      "Use a single weight table and keep the vocabulary indices unchanged.",
    note: "Memory improves while inference time stays close to baseline.",
  },
  positionalEncoding: {
    description: "Test an alternative positional encoding",
    status: "abandoned",
    check:
      "Check whether the encoding can represent the full range of validation sequence lengths.",
    note: "Stopped investigation after finding an incompatible sequence-length assumption.",
  },
  fusedNormalization: {
    description: "Fuse normalization with the residual addition",
    status: "completed",
    parent: "fewerHeads",
    primary: { accuracy: 0.7093, latency_ms: 26.4, memory_mb: 451 },
    check:
      "Preserve the order of operations and compare the fused outputs over short and long sequences.",
    note: "Retains the parent accuracy with fewer kernel launches.",
  },
  eightBitWeights: {
    description: "Quantize projection weights to eight bits",
    status: "completed",
    parent: "narrowFeedForward",
    primary: { accuracy: 0.6678, latency_ms: 35.9, memory_mb: 299 },
    check:
      "Choose quantization scales on training examples and measure accuracy on the fixed validation split.",
    note: "Smallest measured memory footprint; accuracy decreases.",
  },
  distillEmbeddings: {
    description: "Distill the shared-embedding model",
    status: "completed",
    parent: "shareEmbeddings",
    primary: { accuracy: 0.7282, latency_ms: 48.3, memory_mb: 384 },
    check:
      "Reuse the teacher for training and measure only the student at inference.",
    note: "Recovers accuracy without undoing the shared embeddings.",
  },
  compiledGraph: {
    description: "Use a fixed-shape compiled inference graph",
    status: "completed",
    parent: "fusedNormalization",
    primary: { accuracy: 0.7095, latency_ms: 20.9, memory_mb: 492 },
    check:
      "Use the baseline padding contract and record the workspace as part of peak memory.",
    note: "Faster inference uses additional graph workspace.",
  },
  pruneChannels: {
    description: "Prune the least active residual channels",
    status: "completed",
    parent: "narrowFeedForward",
    primary: { accuracy: 0.6517, latency_ms: 33.5, memory_mb: 356 },
    check: "Keep the same channel mask for all validation examples.",
    note: "The aggressive pruning schedule loses accuracy.",
  },
  trainWarmup: {
    description: "Recover accuracy with a longer training warmup",
    status: "completed",
    parent: "pruneChannels",
    primary: { accuracy: 0.6786, latency_ms: 33.6, memory_mb: 355 },
    check:
      "Change the training schedule and keep the inference graph and scoring identical.",
    note: "Training changes recover accuracy at the same inference cost.",
  },
  softmax: {
    description: "Replace the attention softmax approximation",
    status: "completed",
    parent: "fewerHeads",
    primary: { accuracy: 0.6927, latency_ms: 33.8, memory_mb: 473 },
    check:
      "Check normalization on large logits and on rows with masked positions.",
    note: "This completed experiment regresses against its parent.",
  },
  calibrateWeights: {
    description: "Calibrate the quantized projections",
    status: "completed",
    parent: "eightBitWeights",
    primary: { accuracy: 0.6945, latency_ms: 36.4, memory_mb: 300 },
    check:
      "Reuse the training-only calibration inputs across all projection layers.",
    note: "Calibration improves the accuracy of the quantized model.",
  },
  teacherTemperature: {
    description: "Increase teacher temperature during distillation",
    status: "completed",
    parent: "distillEmbeddings",
    primary: { accuracy: 0.7412, latency_ms: 48.1, memory_mb: 386 },
    check:
      "Hold the student architecture fixed and change only the teacher temperature.",
    note: "Highest accuracy so far, with a slower inference trade-off.",
  },
  graphBuffers: {
    description: "Reuse the compiled graph input buffers",
    status: "completed",
    parent: "compiledGraph",
    primary: { accuracy: 0.7093, latency_ms: 19.8, memory_mb: 466 },
    check:
      "Overwrite the full input buffer so padded batches cannot reuse stale values.",
    note: "Avoids an input allocation on each inference.",
  },
  calibratedPruning: {
    description: "Combine calibration with gradual channel pruning",
    status: "completed",
    parent: "calibrateWeights",
    primary: { accuracy: 0.6898, latency_ms: 32.1, memory_mb: 273 },
    check:
      "Recompute calibration scales after pruning before measuring the fixed split.",
    note: "Combines two earlier directions while keeping validation fixed.",
  },
  lowMemoryKernel: {
    description: "Benchmark the low-memory attention kernel",
    status: "failed",
    parent: "fusedNormalization",
    primary: { accuracy: 0.7088, latency_ms: 32.6, memory_mb: 388 },
    check:
      "Keep the attention mask semantics and compare workspace sizes with the parent.",
    note: "Evaluation succeeded, but the Worker exited before submitting its report.",
  },
  firstProjectionPrecision: {
    description: "Explore mixed precision in the first projection",
    status: "cancelled",
    parent: "eightBitWeights",
    check:
      "Keep the later projections quantized and test whether the first is sensitive to precision.",
    note: "The Researcher cancelled this direction after reviewing calibration results.",
  },
  largerBatch: {
    description: "Measure a larger static inference batch",
    status: "interrupted",
    parent: "compiledGraph",
    check:
      "Report latency per example and use the baseline batch padding rules.",
    note: "The Worker was interrupted during an earlier Supervisor run.",
  },
};

const additionalWorkers: Record<string, FixtureWorker> = {
  packedTiles: {
    description: "Pack projection weights into contiguous tiles",
    status: "completed",
    parent: "graphBuffers",
    primary: { accuracy: 0.7098, latency_ms: 15.8, memory_mb: 445 },
    check:
      "Compare remainder tiles with the parent's projection and include tile buffers in peak memory.",
    note: "Tiling reduces inference latency and peak memory after two rounds of corrections.",
    reviewChanges: [
      "Handle the final partial tile when the projection width is not divisible by the tile size.",
      "Count the packing buffer in peak memory and keep the parent's validation split.",
    ],
    compact: true,
  },
  skipPadding: {
    description: "Skip padding tokens during the feed-forward pass",
    status: "completed",
    parent: "narrowFeedForward",
    primary: { accuracy: 0.6863, latency_ms: 31.2, memory_mb: 423 },
    check: "Preserve the outputs and ordering of non-padding tokens.",
    note: "Mixed-length batches spend less time on padding, with comparable accuracy.",
  },
  perChannelScales: {
    description: "Calibrate activation scales per channel",
    status: "completed",
    parent: "calibrateWeights",
    primary: { accuracy: 0.7183, latency_ms: 36.7, memory_mb: 302 },
    check:
      "Derive scales from the training calibration set and freeze them before scoring.",
    note: "Per-channel scales recover accuracy with a small increase in memory.",
  },
  cacheRotaryTables: {
    description: "Cache the rotary position tables",
    status: "completed",
    primary: { accuracy: 0.7002, latency_ms: 42.7, memory_mb: 508 },
    check:
      "Use the same rotary values for every sequence position and measure the allocated cache.",
    note: "The cache saves repeated work, adding 8 MB over baseline.",
  },
  pruneVocabulary: {
    description: "Prune inactive vocabulary rows",
    status: "completed",
    parent: "shareEmbeddings",
    primary: { accuracy: 0.6963, latency_ms: 44.3, memory_mb: 331 },
    check:
      "Select inactive rows on training data, keeping the original token IDs and fallback behavior.",
    note: "The smaller shared table lowers memory with a modest accuracy loss.",
  },
  distillQuantized: {
    description: "Distill logits into the calibrated eight-bit model",
    status: "completed",
    parent: "perChannelScales",
    primary: { accuracy: 0.7332, latency_ms: 37.1, memory_mb: 304 },
    check:
      "Generate teacher logits from training examples and score only the quantized student.",
    note: "The student recovers more accuracy within the low-memory branch.",
  },
  blockedAttention: {
    description: "Recompute attention scores in small blocks",
    status: "completed",
    parent: "fewerHeads",
    primary: { accuracy: 0.7087, latency_ms: 38.4, memory_mb: 312 },
    check:
      "Compare block boundaries and masked positions against the parent's full attention matrix.",
    note: "Recomputation trades extra inference time for a much smaller attention workspace.",
  },
  keepSmallLayersPrecise: {
    description: "Keep small projection layers in higher precision",
    status: "completed",
    parent: "eightBitWeights",
    primary: { accuracy: 0.7034, latency_ms: 39.5, memory_mb: 326 },
    check:
      "Choose the layers before validation and only change their weight precision.",
    note: "Selective precision recovers some accuracy while retaining most of the memory savings.",
  },
  speculativeKernel: {
    description: "Benchmark a speculative fused attention kernel",
    status: "failed",
    parent: "compiledGraph",
    check:
      "Run the fixed validation split, including batches that are not aligned to the tile size.",
    firstRunError:
      "The kernel rejected a batch that was not aligned to the tile size.",
    note: "The formal run failed on an unaligned batch and produced no usable metrics.",
  },
  remapTokens: {
    description: "Try validation-time token remapping",
    status: "abandoned",
    parent: "shareEmbeddings",
    check:
      "Check whether the proposed remapping preserves the fixed validation inputs.",
    reviewChanges: [
      "Token remapping changes the validation inputs, so the resulting scores would not be comparable.",
    ],
    note: "Stopped at review before running the benchmark.",
  },
};

const activeWorkers: Record<string, FixtureWorker> = {
  groupedProjections: {
    description:
      "Implement grouped projection kernels for variable sequence lengths",
    status: "running",
    parent: "calibratedPruning",
    check:
      "Group projections of the same shape without changing the order of sequence outputs.",
    note: "Implement the grouped kernels before requesting the first review.",
  },
  paddingMasks: {
    description: "Review padding-aware attention masks",
    status: "reviewing",
    parent: "fewerHeads",
    check:
      "Check that padded positions cannot contribute to scores, including an all-padding row.",
    note: "Second review checks the mask fix requested in the first round.",
    reviewChanges: [
      "Padding tokens must be excluded from the attention mask. Fix the mask, then request another review.",
    ],
  },
  activationClipping: {
    description: "Evaluate adaptive activation clipping",
    status: "evaluating",
    parent: "calibrateWeights",
    check: "Freeze clipping thresholds before running the validation split.",
    note: "The implementation is approved and its first experiment is running.",
  },
  graphWorkspace: {
    description: "Tune the compiled graph workspace",
    status: "api_error",
    parent: "graphBuffers",
    primary: { accuracy: 0.7094, latency_ms: 21.3, memory_mb: 442 },
    check: "Measure the smaller workspace under the same compiled shapes.",
    note: "A successful experiment is saved; an API quota error blocked the next reply.",
  },
};

type Scenario = FixtureWorker & { key: string };

export function fixtureWorkers(extended: boolean): Scenario[] {
  return Object.entries({
    ...savedWorkers,
    ...(extended ? additionalWorkers : {}),
    ...activeWorkers,
  }).map(([key, worker]) => ({ key, ...worker }));
}

/** The Git-backed examples have named parents and reproducible, overlapping lifetimes. */
export function planDemoWorkers(workers: readonly Scenario[]) {
  const random = fixtureRandom(0x4d595df4);
  const duration = (min: number, max: number) =>
    fixtureDuration(random, min, max);
  const slots = Array<number>(demoConcurrency).fill(0);
  const completed = new Map<string, number>();
  let lastLaunch = 0;
  return workers.map((worker, index) => {
    const slot = slots.indexOf(Math.min(...slots));
    const launchDelay =
      index < demoConcurrency
        ? duration(1, 6)
        : random() < 0.18
          ? duration(35, 76)
          : duration(2, 19);
    const parentEnd = worker.parent ? completed.get(worker.parent) : null;
    if (parentEnd === undefined)
      throw new Error(
        `Unknown completed fixture parent ${worker.parent} for ${worker.key}`,
      );
    const created = Math.max(
      lastLaunch + launchDelay,
      slots[slot]!,
      parentEnd === null ? 0 : parentEnd + duration(3, 27),
    );
    lastLaunch = created;
    const reviews: FixtureInterval[] = [];
    const runs: FixtureInterval[] = [];
    let next = created + duration(55, 173);
    const evaluating = worker.status === "evaluating";
    const willRun = worker.primary || worker.firstRunError || evaluating;
    const rounds =
      (worker.reviewChanges?.length ?? 0) +
      Number(Boolean(willRun || worker.status === "reviewing"));
    for (let round = 0; round < rounds; round++) {
      const last = round === rounds - 1;
      const end =
        worker.status === "reviewing" && last ? null : next + duration(12, 48);
      reviews.push({ start: next, end });
      if (end !== null)
        next = end + (last ? duration(4, 19) : duration(26, 87));
    }
    if (willRun) {
      const count = worker.repeats ? 3 : 1;
      for (let run = 0; run < count; run++) {
        const end = evaluating
          ? null
          : next +
            (worker.firstRunError && run === 0
              ? duration(8, 22)
              : duration(32, 103));
        runs.push({ start: next, end });
        if (end !== null) next = end + duration(4, 23);
      }
    }
    const terminal = TERMINAL_WORKERS.has(worker.status);
    const end = next + duration(7, 38);
    if (worker.status === "completed") completed.set(worker.key, end);
    slots[slot] = terminal ? end + duration(4, 34) : Infinity;
    return { created, reviews, runs, end, terminal };
  });
}

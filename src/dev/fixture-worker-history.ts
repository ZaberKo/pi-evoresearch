import { join } from "node:path";
import { nonDominated } from "../domain/frontier.js";
import { aggregateResult } from "../evaluation/result.js";
import { runOutputRef } from "../evaluation/run-archive.js";
import type {
  Evaluation,
  ExperimentResult,
  Metrics,
  Research,
  Review,
  Worker,
} from "../protocol/index.js";
import { researchTask } from "../task/index.js";
import { experimentRelativePath } from "../worker-paths.js";
import type { RecordFixtureCommit } from "./fixture-artifacts.js";
import {
  fixtureDuration,
  fixtureRandom,
  type FixtureEvent,
} from "./fixture-timeline.js";
import { demoConcurrency } from "./fixture-workers.js";

export const stressWorkerTotal = 10_000;
export const stressConcurrency = 12;

type Model = { accuracy: number; latency_ms: number; memory_mb: number };
type Intervention = { name: string; effect: Model };

const interventions: readonly Intervention[] = [
  {
    name: "Prune residual channels",
    effect: { accuracy: -0.08, latency_ms: -0.15, memory_mb: -0.11 },
  },
  {
    name: "Calibrate attention projections",
    effect: { accuracy: 0.075, latency_ms: 0.014, memory_mb: 0.006 },
  },
  {
    name: "Distill the student model",
    effect: { accuracy: 0.103, latency_ms: 0.006, memory_mb: 0.028 },
  },
  {
    name: "Share embedding weights",
    effect: { accuracy: -0.014, latency_ms: -0.005, memory_mb: -0.15 },
  },
  {
    name: "Fuse normalization operations",
    effect: { accuracy: -0.003, latency_ms: -0.14, memory_mb: 0.022 },
  },
  {
    name: "Reuse inference buffers",
    effect: { accuracy: 0, latency_ms: -0.055, memory_mb: -0.075 },
  },
  {
    name: "Adjust feed-forward width",
    effect: { accuracy: 0.073, latency_ms: 0.12, memory_mb: 0.11 },
  },
  {
    name: "Clip activation outliers",
    effect: { accuracy: 0.033, latency_ms: -0.04, memory_mb: -0.028 },
  },
];

/** Effects get smaller as a branch approaches a practical limit. */
function moveTowardLimit(
  value: number,
  effect: number,
  low: number,
  high: number,
) {
  return value + (effect > 0 ? high - value : value - low) * effect;
}

function propose(
  parent: Model,
  intervention: Intervention,
  random: () => number,
): Model {
  const strength = 0.35 + random() * 1.1;
  const capacity = (random() - random()) * 0.058;
  const setback = random() < 0.2 ? 0.025 + random() * 0.1 : 0;
  const effect = intervention.effect;
  return {
    accuracy: moveTowardLimit(
      parent.accuracy,
      effect.accuracy * strength +
        0.45 * capacity +
        (random() - random()) * 0.045 -
        setback,
      0.55,
      0.89,
    ),
    latency_ms: moveTowardLimit(
      parent.latency_ms,
      effect.latency_ms * strength +
        capacity +
        (random() - random()) * 0.076 +
        0.26 * setback,
      9,
      83,
    ),
    memory_mb: moveTowardLimit(
      parent.memory_mb,
      effect.memory_mb * strength +
        capacity +
        (random() - random()) * 0.06 +
        0.21 * setback,
      152,
      780,
    ),
  };
}

function measure(model: Model, random: () => number): Metrics {
  const latency = Number(
    (model.latency_ms * (1 + (random() - random()) * 0.035)).toFixed(2),
  );
  const coldWarmup = random() < 0.1;
  return {
    primary: {
      accuracy: Number(
        (model.accuracy + (random() - random()) * 0.0038).toFixed(5),
      ),
      latency_ms: latency,
      memory_mb: Math.round(model.memory_mb + (random() - random()) * 8),
    },
    auxiliary: {
      p95_latency_ms: Number(
        (latency * (1.08 + random() * 0.2 + (coldWarmup ? 0.2 : 0))).toFixed(2),
      ),
      notes: coldWarmup
        ? { warmup: "variable", sample: "fixed validation split" }
        : "Stable inference after warmup.",
    },
  };
}

type PlannedWorker = {
  index: number;
  created: number;
  review?: { start: number; end: number };
  evaluation?: { start: number; end: number };
  finished: number;
  outcome: "completed" | "failed" | "abandoned";
};

/** A Researcher turn fills the slots freed so far while the other Workers continue. */
export function planWorkerHistory(
  count: number,
  demoHistoryEnd: number,
): PlannedWorker[] {
  const random = fixtureRandom(0x51ac14e3);
  const duration = (min: number, max: number) =>
    fixtureDuration(random, min, max);
  const plan: PlannedWorker[] = [];
  let active: number[] = [];
  let turn = duration(3, 9);
  while (plan.length < count) {
    active = active.filter((end) => end >= turn);
    // Keep the first few slots available for the Git-backed examples until
    // their measured history is complete.
    const withDemo = turn <= demoHistoryEnd;
    const capacity = stressConcurrency - (withDemo ? demoConcurrency : 0);
    const launches = Math.min(capacity - active.length, count - plan.length);
    let created = turn;
    for (let i = 0; i < launches; i++) {
      const roll = random();
      const outcome =
        roll < 0.023 ? "abandoned" : roll < 0.065 ? "failed" : "completed";
      const job: PlannedWorker = {
        index: plan.length + 1,
        created,
        finished: created + duration(36, 169),
        outcome,
      };
      if (outcome !== "abandoned") {
        const reviewStart =
          created + (random() < 0.08 ? duration(230, 460) : duration(42, 159));
        const reviewEnd = reviewStart + duration(6, 35);
        const evalStart = reviewEnd + duration(1, 21);
        const evalEnd =
          evalStart +
          (random() < 0.09 ? duration(160, 315) : duration(38, 149));
        job.review = { start: reviewStart, end: reviewEnd };
        job.evaluation = { start: evalStart, end: evalEnd };
        job.finished = evalEnd + duration(4, 29);
      }
      plan.push(job);
      active.push(job.finished);
      created += duration(0.65, 3.8);
    }
    turn = Math.max(
      created,
      Math.min(...active, withDemo ? demoHistoryEnd : Infinity) +
        (random() < 0.14 ? duration(22, 76) : duration(2, 18)),
    );
  }
  return plan;
}

type Stage =
  "launch" | "review" | "reviewed" | "evaluate" | "measured" | "finish";

type Candidate = {
  workerId: string | null;
  result: ExperimentResult;
  model: Model;
  sourceCommit: string;
};

type ActiveWorker = {
  worker: Worker;
  model: Model;
  codeCommit: string;
  review?: Review;
  evaluation?: Evaluation;
};

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)]!;
}

function modelFrom({ primary }: ExperimentResult): Model {
  return {
    accuracy: primary.accuracy!,
    latency_ms: primary.latency_ms!,
    memory_mb: primary.memory_mb!,
  };
}

/** Materialize the simulated events in time order, using the frontier at each launch. */
export function* workerHistory(
  research: Research,
  plan: readonly PlannedWorker[],
  demoEvents: readonly FixtureEvent[],
  recordCommit: RecordFixtureCommit,
): Generator<FixtureEvent> {
  const random = fixtureRandom(0xd47e013a);
  const timing = plan
    .flatMap((job) => {
      const steps: { at: number; stage: Stage; job: PlannedWorker }[] = [
        { at: job.created, stage: "launch", job },
        { at: job.finished, stage: "finish", job },
      ];
      if (job.review && job.evaluation)
        steps.push(
          { at: job.review.start, stage: "review", job },
          { at: job.review.end, stage: "reviewed", job },
          { at: job.evaluation.start, stage: "evaluate", job },
          { at: job.evaluation.end, stage: "measured", job },
        );
      return steps;
    })
    .sort(
      (a, b) =>
        a.at - b.at ||
        Number(b.stage === "launch") - Number(a.stage === "launch"),
    );
  const task = researchTask(research);
  const baseline: Candidate = {
    workerId: null,
    result: research.baseline.result,
    model: modelFrom(research.baseline.result),
    sourceCommit: research.baseline.commit,
  };
  let frontier = [baseline];
  const dominated: Candidate[] = [];
  const addResult = (candidate: Candidate) => {
    const candidates = [...frontier, candidate];
    frontier = nonDominated(
      candidates,
      task.primary,
      (item, metric) => item.result.primary[metric.key],
    );
    // A dominated result stays dominated as new measurements arrive.
    const surviving = new Set(frontier);
    for (const item of candidates)
      if (item.workerId && !surviving.has(item)) dominated.push(item);
  };
  const active = new Map<number, ActiveWorker>();
  const researchId = research.research_id;
  let demoCursor = 0;

  for (const { at: offset, stage, job } of timing) {
    const at = research.created_at + offset;
    while (demoCursor < demoEvents.length && demoEvents[demoCursor]!.at < at) {
      const event = demoEvents[demoCursor++]!;
      const worker = event.worker;
      if (
        worker?.status === "completed" &&
        worker.result &&
        worker.final_commit
      )
        addResult({
          workerId: worker.worker_id,
          result: worker.result,
          model: modelFrom(worker.result),
          sourceCommit: worker.final_commit,
        });
      yield event;
    }
    if (stage === "launch") {
      const branch = random();
      // Bias the frontier choice toward recent results while retaining older ones.
      const parent =
        branch < 0.01
          ? baseline
          : branch < 0.2 && dominated.length
            ? pick(dominated, random)
            : frontier[
                Math.floor(
                  Math.max(random(), random(), random()) * frontier.length,
                )
              ]!;
      const intervention = pick(interventions, random);
      const serial = String(job.index).padStart(5, "0");
      const workerId = "load" + serial.padStart(8, "0");
      const worktree = join(research.directory, workerId);
      const experiment = join(worktree, "evo-" + workerId);
      const description = `Stress proposal ${serial}: ${intervention.name}`;
      const worker: Worker = {
        worker_id: workerId,
        research_id: researchId,
        parent_worker_id: parent.workerId,
        parent_commit: parent.sourceCommit,
        status: "running",
        description,
        assignment: {
          file_path: join(experiment, "assignment.md"),
          content: `# ${description}\n\nCompare accuracy, latency and memory against the parent under the fixed validation split.\n`,
        },
        worktree_path: worktree,
        branch: "demo/" + workerId,
        experiment_path: experiment,
        created_at: at,
        finished_at: null,
        final_commit: null,
        report: null,
        result: null,
        session: null,
        researcher_session_snapshot: null,
        last_error: null,
      };
      const model = propose(parent.model, intervention, random);
      const codeCommit = recordCommit({
        worker,
        at,
        parent: worker.parent_commit,
        message: "Prepare demo proposal: " + description,
        files: {
          "model.json":
            JSON.stringify(
              { architecture: intervention.name, model },
              null,
              2,
            ) + "\n",
          [experimentRelativePath(worker) + "/assignment.md"]:
            worker.assignment.content,
        },
      });
      active.set(job.index, { worker, model, codeCommit });
      yield { at, type: "worker_changed", worker, launched: true };
      continue;
    }

    const state = active.get(job.index)!;
    const { worker } = state;
    switch (stage) {
      case "review": {
        const review: Review = {
          review_id: worker.worker_id + "-review",
          reviewer_id: worker.worker_id + "-reviewer",
          research_id: researchId,
          worker_id: worker.worker_id,
          reviewed_commit: state.codeCommit,
          status: "running",
          decision: null,
          feedback: "",
          session: null,
          created_at: at,
          finished_at: null,
          last_error: null,
        };
        state.review = review;
        worker.status = "reviewing";
        yield { at, type: "review_started", worker, review };
        break;
      }
      case "reviewed": {
        const review = state.review!;
        review.status = "completed";
        review.decision = "approved";
        review.feedback = "The proposal preserves the fixed validation split.";
        review.finished_at = at;
        worker.status = "running";
        yield { at, type: "implementation_reviewed", worker, review };
        break;
      }
      case "evaluate": {
        const output = join(worker.experiment_path, "run-1");
        const evaluation: Evaluation = {
          evaluation_id: worker.worker_id + "-1",
          research_id: researchId,
          worker_id: worker.worker_id,
          run_number: 1,
          output_directory: output,
          output_commit: null,
          archive_error: null,
          code_commit: state.review!.reviewed_commit,
          command: `uv run evaluate.py --output evo-${worker.worker_id}/run-1`,
          status: "running",
          created_at: at,
          finished_at: null,
          pid: null,
          process_start_identity: null,
          exit_code: null,
          metrics: null,
          log_path: join(output, "execution.log"),
          error: null,
        };
        state.evaluation = evaluation;
        worker.status = "evaluating";
        yield { at, type: "evaluation_started", worker, evaluation };
        break;
      }
      case "measured": {
        const evaluation = state.evaluation!;
        const failed = job.outcome === "failed";
        evaluation.status = failed ? "failed" : "succeeded";
        evaluation.finished_at = at;
        evaluation.exit_code = failed ? 1 : 0;
        evaluation.metrics = failed ? null : measure(state.model, random);
        evaluation.error = failed
          ? random() < 0.55
            ? "The benchmark timed out during warmup."
            : "The checkpoint could not be loaded."
          : null;
        const output = experimentRelativePath(worker) + "/run-1";
        const log =
          `Worker ${worker.worker_id} · run-1\n` +
          (evaluation.error
            ? `Evaluation failed. ${evaluation.error}\n`
            : `Evaluation completed in ${((at - evaluation.created_at) / 1000).toFixed(1)}s.\n`);
        const files = { [output + "/execution.log"]: log };
        if (evaluation.metrics)
          files[output + "/metrics.json"] =
            JSON.stringify(evaluation.metrics, null, 2) + "\n";
        evaluation.output_commit = recordCommit({
          worker,
          at,
          message: "Save run-1 outputs for Worker " + worker.worker_id,
          files,
          retainedRef: runOutputRef(evaluation),
        });
        worker.status = "running";
        yield { at, type: "evaluation_finished", worker, evaluation };
        break;
      }
      case "finish": {
        const evaluation = state.evaluation;
        worker.status = job.outcome;
        worker.finished_at = at;
        if (job.outcome === "completed" || job.outcome === "abandoned") {
          const result = evaluation?.metrics
            ? aggregateResult(task, [
                { number: evaluation.run_number, metrics: evaluation.metrics },
              ])
            : null;
          if (job.outcome === "completed" && !result)
            throw new Error(
              "Fixture Worker completed without metrics: " + worker.worker_id,
            );
          const summary = result
            ? [
                `Run ${result.selected_runs[0]} completed on the fixed validation split.`,
                "",
                ...Object.entries(result.primary).map(
                  ([key, value]) => `- ${key}: ${value}`,
                ),
                `- p95_latency_ms: ${result.auxiliary.p95_latency_ms}`,
              ].join("\n")
            : "Stopped this trial early to free a Worker slot. No formal evaluation was run.";
          const report = `# ${worker.description}\n\n${summary}\n`;
          const experiment = experimentRelativePath(worker);
          const files = { [experiment + "/report.md"]: report };
          if (result)
            files[experiment + "/result.json"] =
              JSON.stringify(result, null, 2) + "\n";
          worker.report = {
            file_path: join(worker.experiment_path, "report.md"),
            content: report,
          };
          worker.result = result;
          worker.final_commit = recordCommit({
            worker,
            at,
            message: "Record demo completion for Worker " + worker.worker_id,
            files,
          });
          if (result)
            addResult({
              workerId: worker.worker_id,
              result,
              model: state.model,
              sourceCommit: worker.final_commit,
            });
        } else if (evaluation?.error) {
          worker.last_error = {
            source: "worker",
            operation: "run",
            message: evaluation.error,
            occurred_at: new Date(at).toISOString(),
          };
        }
        yield { at, type: "worker_changed", worker };
        active.delete(job.index);
        break;
      }
    }
  }
  yield* demoEvents.slice(demoCursor);
}

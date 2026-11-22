import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { aggregateResult } from "../evaluation/result.js";
import type {
  Evaluation,
  Metrics,
  Research,
  Review,
  Worker,
} from "../protocol/index.js";
import type { Mutation, Store } from "../store/index.js";
import { events } from "../store/schema.js";
import { researchTask } from "../task/index.js";
import { fixtureRandom } from "./fixture-workers.js";

export const stressWorkerTotal = 10_000;

const interventions = [
  "Prune residual channels",
  "Calibrate attention projections",
  "Distill the student model",
  "Share embedding weights",
  "Fuse normalization operations",
  "Reuse inference buffers",
  "Adjust feed-forward width",
  "Clip activation outliers",
];

/** A reproducible progression with noisy accuracy, latency and memory trade-offs. */
function measurements(index: number, count: number): Metrics {
  const progress = index / count;
  const capacity = ((index * 2053) % 4093) / 4093;
  const noise = ((index * 337) % 997) / 997;
  const latency = Number(
    (26 + capacity * 23 + noise * 5 - progress * 9).toFixed(2),
  );
  return {
    primary: {
      accuracy: Number(
        (0.68 + capacity * 0.14 + noise * 0.03 + progress * 0.04).toFixed(5),
      ),
      latency_ms: latency,
      memory_mb: Math.round(
        250 + capacity * 250 + (1 - noise) * 40 - progress * 45,
      ),
    },
    auxiliary: {
      p95_latency_ms: Number((1.16 * latency + 4 * noise).toFixed(2)),
      notes:
        noise > 0.8
          ? { warmup: "variable", sample: "fixed validation split" }
          : "Stable inference after warmup.",
    },
  };
}

/** Seed replayable records in the isolated fixture DB without building thousands of worktrees. */
export function seedWorkerHistory(
  store: Store,
  research: Research,
  intervals: readonly number[],
) {
  const researchId = research.research_id;
  const task = researchTask(research);
  const random = fixtureRandom(0x51ac14e3);
  let waveEnd = 10;
  let completed: string[] = [];
  const parentWaves: string[][] = [];
  const stamp = store.orm
    .update(events)
    .set({ created_at: sql`${sql.placeholder("time")}` })
    .where(
      and(
        eq(events.research_id, researchId),
        eq(events.seq, sql.placeholder("seq")),
      ),
    )
    .prepare();
  store.batch((mutate) => {
    // Before launch the server has no readers. Place the initial event and
    // synthetic transitions on the same clock as their entity timestamps.
    store.orm
      .update(events)
      .set({ created_at: research.created_at })
      .where(and(eq(events.research_id, researchId), eq(events.seq, 1)))
      .run();
    const record = (type: string, time: number, apply: (m: Mutation) => void) =>
      stamp.run({ seq: mutate(researchId, type, apply).seq, time });
    let nextCreatedAt = research.created_at + 1000;
    for (const [offset, interval] of intervals.entries()) {
      const index = offset + 1;
      if (index > waveEnd) {
        // Carry a few completed candidates forward. Most proposals build on the
        // latest wave, with occasional returns to earlier branches or baseline.
        const anchors: string[] = [];
        const count = 4 + Math.floor(random() * 6);
        while (completed.length && anchors.length < count)
          anchors.push(
            completed.splice(Math.floor(random() * completed.length), 1)[0]!,
          );
        if (anchors.length) parentWaves.push(anchors);
        completed = [];
        waveEnd += 26 + Math.floor(random() * 35);
      }
      const earlierWaves = Math.min(4, parentWaves.length - 1);
      const wavesBack =
        earlierWaves > 0 && random() < 0.14
          ? 1 + Math.floor(random() * earlierWaves)
          : 0;
      const parents = parentWaves.at(-1 - wavesBack);
      const parent =
        parents && random() >= 0.002
          ? parents[Math.floor(random() * parents.length)]!
          : null;
      const serial = String(index).padStart(5, "0");
      const workerId = "load" + serial.padStart(8, "0");
      const worktree = join(research.directory, workerId);
      const experiment = join(worktree, "evo-" + workerId);
      const description = `Stress proposal ${serial}: ${interventions[(index - 1) % interventions.length]}`;
      const createdAt = nextCreatedAt;
      nextCreatedAt += interval;
      const finishedAt = nextCreatedAt - 2000;
      const worker: Worker = {
        worker_id: workerId,
        research_id: researchId,
        parent_worker_id: parent,
        parent_commit: research.baseline.commit,
        status: "running",
        description,
        assignment: {
          file_path: join(experiment, "assignment.md"),
          content: `# ${description}\n\nCompare against the parent under the fixed validation split.`,
        },
        worktree_path: worktree,
        branch: "demo/" + workerId,
        experiment_path: experiment,
        created_at: createdAt,
        finished_at: null,
        final_commit: null,
        report: null,
        result: null,
        session: null,
        researcher_session_snapshot: null,
        last_error: null,
      };
      record("worker_changed", createdAt, (mutation) => {
        mutation.research.worker_launches++;
        store.saveWorker(mutation, worker);
      });
      const abandoned = index % 53 === 0;
      const failed = index % 37 === 0;
      if (!abandoned) {
        const review: Review = {
          review_id: workerId + "-review",
          reviewer_id: workerId + "-reviewer",
          research_id: researchId,
          worker_id: workerId,
          reviewed_commit: research.baseline.commit,
          status: "completed",
          decision: "approved",
          feedback: "The proposal preserves the fixed validation split.",
          session: null,
          created_at: createdAt + 2000,
          finished_at: createdAt + 4000,
          last_error: null,
        };
        const output = join(experiment, "run-1");
        const evaluation: Evaluation = {
          evaluation_id: workerId + "-1",
          research_id: researchId,
          worker_id: workerId,
          run_number: 1,
          output_directory: output,
          output_commit: null,
          archive_error: null,
          code_commit: review.reviewed_commit,
          command: `uv run evaluate.py --output evo-${workerId}/run-1`,
          status: "running",
          created_at: createdAt + 5000,
          finished_at: null,
          pid: null,
          process_start_identity: null,
          exit_code: null,
          metrics: null,
          log_path: join(output, "execution.log"),
          error: null,
        };
        record("evaluation_started", evaluation.created_at, (mutation) => {
          worker.status = "evaluating";
          store.saveWorker(mutation, worker);
          store.saveReview(mutation, review);
          store.saveEvaluation(mutation, evaluation);
        });
        evaluation.status = failed ? "failed" : "succeeded";
        evaluation.finished_at = finishedAt;
        evaluation.exit_code = failed ? 1 : 0;
        evaluation.error = failed
          ? "The benchmark exceeded its memory allowance."
          : null;
        evaluation.metrics = failed
          ? null
          : measurements(index, intervals.length);
        if (evaluation.metrics) {
          worker.result = aggregateResult(task, [
            { number: 1, metrics: evaluation.metrics },
          ]);
          completed.push(workerId);
        } else {
          worker.last_error = {
            source: "worker",
            operation: "run",
            message: evaluation.error!,
            occurred_at: new Date(evaluation.finished_at).toISOString(),
          };
        }
        worker.status = failed ? "failed" : "completed";
        worker.finished_at = finishedAt;
        record("evaluation_finished", finishedAt, (mutation) => {
          store.saveEvaluation(mutation, evaluation);
          store.saveWorker(mutation, worker);
        });
      } else {
        worker.status = "abandoned";
        worker.finished_at = finishedAt;
        record("worker_changed", finishedAt, (mutation) =>
          store.saveWorker(mutation, worker),
        );
      }
    }
  });
}

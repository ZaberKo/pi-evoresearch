import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeConfig } from "../config/index.js";
import { aggregateResult } from "../evaluation/result.js";
import { selectResultRuns } from "../evaluation/run-selection.js";
import { saveWorkerRecords } from "../evaluation/worker-records.js";
import { createWorktree, git, head } from "../git.js";
import { reference } from "../pi/session-records.js";
import type {
  Research,
  ExperimentResult,
  Review,
  TaskLimits,
  Worker,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import { workerPaths } from "../worker-paths.js";
import { id } from "../util.js";
import { researchTask } from "../task/index.js";
import { addFixtureRuns } from "./fixture-runs.js";
import {
  finishWorkerSession,
  seedFixtureReview,
  seedResearcherSession,
  seedWorkerSession,
  workerConversation,
} from "./fixture-sessions.js";
import { researchFixtureDocuments } from "./fixture-spec.js";
import {
  demoConcurrency,
  fixtureWorkers,
  planDemoWorkers,
} from "./fixture-workers.js";
import {
  importFixtureHistory,
  saveWorkerArtifact,
  seedBaseline,
} from "./fixture-artifacts.js";
import {
  planWorkerHistory,
  stressConcurrency,
  stressWorkerTotal,
  workerHistory,
} from "./fixture-worker-history.js";
import {
  fixtureRandom,
  writeFixtureTimeline,
  type FixtureEvent,
  type FixtureInterval,
} from "./fixture-timeline.js";

export type FixtureSize = "standard" | "10k";

/** Write one scenario in the order its records become visible in history. */
export async function seedFixtureData(
  store: Store,
  directory: string,
  size: FixtureSize = "standard",
) {
  const researchId = id();
  const scenarios = fixtureWorkers(size === "standard");
  const demo = planDemoWorkers(scenarios);
  const demoHistoryEnd = Math.max(
    ...demo.filter(({ terminal }) => terminal).map(({ end }) => end),
  );
  const history =
    size === "10k"
      ? planWorkerHistory(stressWorkerTotal - scenarios.length, demoHistoryEnd)
      : [];
  // Leave the live Git-backed scenarios open at the end of the 10k replay.
  const liveShift = history.length
    ? Math.max(...history.map(({ finished }) => finished)) +
      22_000 -
      Math.min(
        ...demo
          .filter(({ terminal }) => !terminal)
          .map(({ created }) => created),
      )
    : 0;
  const limits: TaskLimits = {
    max_concurrent_workers:
      size === "10k" ? stressConcurrency : demoConcurrency,
    max_proposals: size === "10k" ? null : scenarios.length + 8,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const started =
    Date.now() -
    30_000 -
    Math.max(
      ...demo.map(({ end, terminal }) => end + (terminal ? 0 : liveShift)),
    );
  const config = mergeConfig();
  const { repo, branch, baseline } = await seedBaseline(directory);
  const research: Research = {
    research_id: researchId,
    directory: join(repo, ".evoresearch", researchId),
    ...researchFixtureDocuments({
      path: join(repo, "research.md"),
      raw: "# Disposable research fixture",
      hash: "demo",
      comparison_hash: "demo",
      repo,
      base_branch: branch,
      title:
        size === "10k"
          ? "Model architecture search (10k demo)"
          : "Model architecture search (demo)",

      primary: [
        {
          key: "accuracy",
          direction: "max",
          description: "Validation accuracy",
        },
        {
          key: "latency_ms",
          direction: "min",
          description: "Median inference latency",
        },
        { key: "memory_mb", direction: "min", description: "Peak memory" },
      ],
      auxiliary: [
        {
          key: "p95_latency_ms",
          direction: "min",
          description: "95th percentile inference latency",
        },
        { key: "notes", description: "Observed behavior" },
      ],
      limits,
    }),
    baseline,
    config,
    status: "running",
    pause_reason: null,
    created_at: started,
    state_version: 1,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    supervisor_url: null,
    supervisor_instance_id: id(),
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  };
  for (const document of [
    research.research_instructions,
    research.research_specification,
  ])
    await writeFile(document.file_path, document.content);
  await git(repo, ["add", "research.md", "research_spec.json"]);
  await git(repo, ["commit", "--quiet", "-m", "Record demo research task"]);
  baseline.commit = await head(repo);
  store.createResearch(research);
  const researcher = seedResearcherSession(research);
  const conversations = [researcher.conversation];
  // Prepare worktrees in parent order. The published timeline models the
  // Workers executing concurrently, independently of when Git files are built.
  const demoEvents: FixtureEvent[] = [
    {
      at: research.created_at + 1_000,
      type: "session_updated",
      researcherSession: researcher.session,
    },
  ];
  const record = (event: FixtureEvent) =>
    demoEvents.push(structuredClone(event));
  const random = fixtureRandom(0x61f810de);
  const workers = new Map<string, Worker>();
  for (const [i, scenario] of scenarios.entries()) {
    const { status, description, note, primary, check, repeats } = scenario;
    const plan = demo[i]!;
    const origin = started + (plan.terminal ? 0 : liveShift);
    const absolute = ({ start, end }: FixtureInterval): FixtureInterval => ({
      start: origin + start,
      end: end === null ? null : origin + end,
    });
    const workerId = id();
    const parent = scenario.parent ? workers.get(scenario.parent) : undefined;
    const paths = workerPaths(research.directory, workerId);
    const { worktree_path: worktree, experiment_path: experiment } = paths;
    const createdAt = origin + plan.created;
    const endedAt = origin + plan.end;
    const worker: Worker = {
      worker_id: workerId,
      research_id: researchId,
      parent_worker_id: parent?.worker_id ?? null,
      parent_commit: parent?.final_commit ?? baseline.commit,
      status: "running",
      description,
      assignment: {
        file_path: paths.assignment,
        content:
          "# " +
          description +
          "\n\nImplement this proposal on top of its parent. Compare accuracy, latency and memory using the fixed validation split.\n\n" +
          check,
      },
      worktree_path: worktree,
      branch: paths.branch,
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
    await createWorktree(researchTask(research), worker);
    const modelPath = join(worktree, "model.json");
    const parentModel = await readFile(modelPath, "utf8");
    await mkdir(experiment);
    await writeFile(worker.assignment.file_path, worker.assignment.content);
    let implementation =
      JSON.stringify({ architecture: description }, null, 2) + "\n";
    await writeFile(modelPath, implementation);
    let codeCommit = await saveWorkerArtifact(
      worker,
      ".",
      "Prepare demo proposal: " + description,
    );
    const session = seedWorkerSession(directory, worker, parentModel, check);
    worker.session = reference(session);
    record({ at: createdAt, type: "worker_changed", worker, launched: true });
    const measurements = primary
      ? {
          selected_runs: repeats ? [2, 3] : [1],
          primary,
          auxiliary: {
            p95_latency_ms: Number(
              (repeats
                ? 37.6
                : primary.latency_ms! * (1.1 + 0.24 * random())
              ).toFixed(1),
            ),
            notes: (repeats ? [2, 3] : [1]).map((number) =>
              repeats ? { repeat: number, observation: note } : note,
            ),
          },
        }
      : null;
    let result: ExperimentResult | null = null;
    const reviews: Review[] = [];
    for (const [round, time] of plan.reviews.entries()) {
      const change = scenario.reviewChanges?.[round];
      const decision = change
        ? "changes_requested"
        : status === "reviewing"
          ? null
          : "approved";
      const { review, conversation } = seedFixtureReview(worker, {
        directory,
        workerSession: session,
        implementation,
        check,
        codeCommit,
        decision,
        feedback:
          change ??
          (decision === null
            ? "I am checking the revised padding mask against the original validation rules."
            : "The implementation keeps the evaluation split fixed and addresses the requested check."),
        previousFeedback: scenario.reviewChanges?.[round - 1],
        compact: scenario.compact && round === 0,
        time: absolute(time),
        record,
      });
      reviews.push(review);
      if (conversation) conversations.push(conversation);
      if (change && round + 1 < plan.reviews.length) {
        implementation =
          JSON.stringify(
            {
              architecture: description,
              review_fix: true,
              review_changes: scenario.reviewChanges?.slice(0, round + 1),
            },
            null,
            2,
          ) + "\n";
        await writeFile(modelPath, implementation);
        codeCommit = await saveWorkerArtifact(
          worker,
          "model.json",
          "Address demo review feedback",
        );
      }
    }
    if (plan.runs.length) {
      const runs = await addFixtureRuns(worker, {
        codeCommit,
        session,
        measurements,
        timings: plan.runs.map(absolute),
        firstRunError: scenario.firstRunError,
        record,
      });
      if (status === "completed") {
        const { selected } = await selectResultRuns(
          worker,
          await head(worktree),
          runs,
          reviews,
        );
        result = aggregateResult(
          researchTask(research),
          selected.map((run) => ({
            number: run.run_number,
            metrics: run.metrics!,
          })),
        );
      }
    }
    worker.status = status;
    if (
      status === "failed" ||
      status === "interrupted" ||
      status === "api_error"
    )
      worker.last_error = {
        source: status === "interrupted" ? "supervisor" : "worker",
        operation:
          status === "api_error"
            ? "model_request"
            : status === "interrupted"
              ? "shutdown"
              : "run",
        occurred_at: new Date(endedAt).toISOString(),
        message:
          status === "api_error"
            ? "HTTP 429: Demo Worker quota exhausted."
            : note,
      };
    if (status === "cancelled") {
      worker.cancellation = { reason: note, requested_at: endedAt - 9_000 };
      worker.status = "cancelling";
      record({
        at: worker.cancellation.requested_at,
        type: "worker_cancelling",
        worker,
      });
      worker.status = "cancelled";
    }
    if (plan.terminal) {
      worker.finished_at = endedAt;
      if (status === "completed" || status === "abandoned") {
        worker.result = result;
        const reportText =
          "# " +
          description +
          "\n\n" +
          note +
          (result
            ? "\n\nThe successful runs use the approved implementation and the fixed validation split."
            : "\n\nNo formal evaluation was run.");
        const saved = await saveWorkerRecords(
          worker,
          await head(worktree),
          reportText,
          result,
        );
        worker.report = saved.report;
        worker.final_commit = saved.commit;
      }
    }
    if (status !== "reviewing" && status !== "evaluating") {
      worker.session = finishWorkerSession(session, worker, note);
      record({ at: endedAt, type: "worker_changed", worker });
    }
    if (!plan.terminal) conversations.push(workerConversation(session, worker));
    workers.set(scenario.key, worker);
  }
  demoEvents.sort((a, b) => a.at - b.at);
  const timeline = history.length
    ? await importFixtureHistory(repo, (commit) =>
        workerHistory(research, history, demoEvents, commit),
      )
    : demoEvents;
  writeFixtureTimeline(store, research, timeline);
  return { researchId, conversations, dashboard: config.effective.dashboard };
}

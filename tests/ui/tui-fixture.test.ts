import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { command, get, sessionLog, snapshot } from "../../src/client.js";
import { startFixture } from "../../src/dev/fixtures.js";
import { Store } from "../../src/store/index.js";
import { Queries } from "../../src/store/queries.js";
import { events as researchEvents } from "../../src/store/schema.js";
import { SnapshotReplay } from "../../src/store/snapshot.js";
import { paretoFront, resultPoints } from "../../src/domain/frontier.js";
import { liveConversation } from "../../src/ui/remote-session.js";
import { populationView } from "../../src/ui/population.js";
import { aggregateResult } from "../../src/evaluation/result.js";
import { checkBaseline } from "../../src/evaluation/baseline.js";
import { validateWorkerState } from "../../src/evaluation/validation.js";
import { selectResultRuns } from "../../src/evaluation/run-selection.js";
import {
  readRunFile,
  runOutputRef,
  validateRunOutputCommit,
} from "../../src/evaluation/run-archive.js";
import { git, readCommittedText } from "../../src/git.js";
import { experimentRelativePath } from "../../src/worker-paths.js";
import {
  TERMINAL_WORKERS,
  type SessionLogPage,
  type Worker,
} from "../../src/protocol/index.js";

let cacheDirectory: string;
beforeAll(async () => {
  cacheDirectory = await mkdtemp(join(tmpdir(), "evo-fixture-cache-"));
});
afterAll(async () => {
  await rm(cacheDirectory, { recursive: true, force: true });
});

function hasUnevenGaps(times: number[]) {
  return new Set(times.slice(1).map((time, i) => time - times[i]!)).size > 1;
}

function recordedMessages(log: SessionLogPage) {
  return (log.entries as SessionEntry[]).flatMap((entry) =>
    entry.type === "message" ? [entry.message] : [],
  );
}

function recordedToolCalls(log: SessionLogPage) {
  return recordedMessages(log).flatMap((message) =>
    message.role === "assistant"
      ? message.content.filter((part) => part.type === "toolCall")
      : [],
  );
}

function peakConcurrentWorkers(workers: readonly Worker[]) {
  const changes = workers
    .flatMap((worker) => [
      { time: worker.created_at, change: 1 },
      ...(worker.finished_at === null
        ? []
        : [{ time: worker.finished_at, change: -1 }]),
    ])
    .sort((a, b) => a.time - b.time || a.change - b.change);
  let active = 0;
  let peak = 0;
  for (const { change } of changes) {
    active += change;
    peak = Math.max(peak, active);
  }
  return peak;
}

it.each(["running", "paused", "stopped"] as const)(
  "serves %s demo data through the TUI's session and input APIs",
  async (status) => {
    const { connection, close, runtimeDirectory } = await startFixture({
      ui: "tui",
      status,
      cacheDirectory,
    });
    try {
      const data = await snapshot(connection);
      expect(data.research.status).toBe(status);
      expect(data.workers).toHaveLength(32);
      expect(
        hasUnevenGaps(data.workers.map((worker) => worker.created_at)),
      ).toBe(true);
      expect(peakConcurrentWorkers(data.workers)).toBe(4);
      const completedRuns = data.evaluations.filter(
        (run) => run.finished_at !== null,
      );
      expect(
        new Set(completedRuns.map((run) => run.finished_at! - run.created_at))
          .size,
      ).toBeGreaterThan(4);
      expect(await checkBaseline(data.task)).toEqual(data.research.baseline);
      const view = (index: number, page: "list" | "details") =>
        populationView({
          snapshot: data,
          rows: data.workers,
          index,
          page,
          width: 120,
          height: 35,
          scroll: 0,
        }).lines.join("\n");
      expect(view(-1, "list")).toContain("Aux: p95_latency_ms 62");
      expect(view(-1, "details")).toMatch(
        /p95_latency_ms ↓ lower is better:\s+62/,
      );
      expect(view(-1, "details")).toContain("Prepared baseline");
      expect(
        new Set(data.workers.map((worker) => worker.description)).size,
      ).toBe(data.workers.length);
      for (const worker of data.workers) {
        if (worker.parent_worker_id) {
          const parent = data.workers.find(
            (candidate) => candidate.worker_id === worker.parent_worker_id,
          )!;
          expect(parent.status).toBe("completed");
          expect(parent.finished_at).toBeLessThan(worker.created_at);
          expect(worker.parent_commit).toBe(parent.final_commit);
        }
        expect(worker.finished_at === null).toBe(
          !TERMINAL_WORKERS.has(worker.status),
        );
        if (worker.status === "abandoned") {
          expect(worker.report?.content).toContain(
            "No formal evaluation was run",
          );
          expect(worker.final_commit).toMatch(/^[a-f0-9]{40}$/);
        }
        if (worker.status !== "completed") {
          expect(worker.result).toBeNull();
          continue;
        }
        const evaluations = data.evaluations.filter(
          (run) => run.worker_id === worker.worker_id,
        );
        const runs = evaluations.filter((run) => run.status === "succeeded");
        expect(worker.result).toEqual(
          aggregateResult(
            data.task,
            runs.map((run) => ({
              number: run.run_number,
              metrics: run.metrics!,
            })),
          ),
        );
        for (const run of runs)
          expect(
            JSON.parse(
              await readFile(
                join(run.output_directory, "metrics.json"),
                "utf8",
              ),
            ),
          ).toEqual(run.metrics);
        if (status === "running") {
          await validateWorkerState(
            data.task,
            worker,
            evaluations,
            "completion",
          );
          const beforeCompletion = (
            await git(worker.worktree_path, [
              "rev-parse",
              worker.final_commit + "^",
            ])
          ).trim();
          const selected = await selectResultRuns(
            worker,
            beforeCompletion,
            evaluations,
            data.reviews,
          );
          expect(selected.selected.map((run) => run.run_number)).toEqual(
            worker.result!.selected_runs,
          );
          for (const run of runs) {
            await validateRunOutputCommit(worker, run, run.output_commit!);
            expect(
              (
                await git(worker.worktree_path, [
                  "rev-parse",
                  runOutputRef(run),
                ])
              ).trim(),
            ).toBe(run.output_commit);
          }
        }
      }
      expect(dirname(runtimeDirectory)).toBe(
        fileURLToPath(new URL("../../.evoresearch-fixtures", import.meta.url)),
      );
      const context = await sessionLog(
        connection,
        "researcher",
        undefined,
        "context",
      );
      const history = await sessionLog(connection, "researcher");
      expect(context.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "compaction" }),
        ]),
      );
      expect(history.path).toBe(context.path);
      expect(existsSync(history.path!)).toBe(true);
      expect(history.next_before).toBeGreaterThan(0);
      expect(history.total).toBeGreaterThan(context.total);

      const session = await liveConversation(connection, "researcher");
      const message = () =>
        command(connection, "message", {
          text: "Inspect this run",
          mode: "queue",
        });
      if (status === "running") {
        expect(session.reset?.display.response_speed).toMatchObject({
          tokens_per_second: 84.3,
        });
        await message();
        const updated = await snapshot(connection);
        expect(updated.messages.at(-1)?.text).toBe("Inspect this run");
      } else if (status === "paused") {
        expect(data.research.researcher_status).toBe("api_error");
        expect(session.reset?.display.response_speed).toBeNull();
        await expect(message()).rejects.toThrow(/input is unavailable/);
      } else {
        expect(session.live).toBe(false);
        expect(data.timing.stopped_at).toBeGreaterThan(
          data.research.created_at,
        );
        expect(data.workers.map((worker) => worker.status)).toContain(
          "interrupted",
        );
        expect(
          data.reviews.some((review) => review.status === "interrupted"),
        ).toBe(true);
        await expect(message()).rejects.toThrow(/read-only inspection/);
      }

      const completedWorker = data.workers.find(
        (worker) => worker.description === "Reduce attention heads",
      )!;
      const [earlier, later] = data.reviews.filter(
        (review) => review.worker_id === completedWorker.worker_id,
      );
      expect(earlier?.decision).toBe("changes_requested");
      expect(later?.decision).toBe("approved");
      expect(earlier?.worker_id).toBe(later?.worker_id);
      const latest = await sessionLog(
        connection,
        "reviewer:" + later!.worker_id,
      );
      expect(latest.path).toBe(later!.session?.file_path);
      expect(latest.path).not.toBe(earlier!.session?.file_path);
      const completedIndex = data.workers.indexOf(completedWorker);
      expect(view(completedIndex, "list")).toContain(
        "Aux: p95_latency_ms 37.6",
      );
      expect(view(completedIndex, "details")).toMatch(
        /p95_latency_ms ↓ lower is better:\s+37\.6/,
      );
      expect(view(completedIndex, "details")).toContain('"repeat": 2');
      const artifact = (kind: string, evaluation?: string, seq?: number) =>
        get<{ text: string }>(
          connection,
          "/api/artifact?worker=" +
            completedWorker.worker_id +
            "&kind=" +
            kind +
            (evaluation ? "&evaluation_id=" + evaluation : "") +
            (seq ? "&as_of=" + seq : ""),
        );
      const resultArtifact = await artifact("result");
      expect(JSON.parse(resultArtifact.text)).toEqual(completedWorker.result);
      expect((await artifact("report")).text).toContain(
        completedWorker.description,
      );
      const abandoned = data.workers.find(
        (worker) => worker.status === "abandoned",
      )!;
      expect(
        (
          await get<{ text: string }>(
            connection,
            "/api/artifact?worker=" + abandoned.worker_id + "&kind=report",
          )
        ).text,
      ).toContain("No formal evaluation was run");
      const reviewing = data.workers.find(
        (worker) =>
          worker.description === "Review padding-aware attention masks",
      )!;
      const rounds = data.reviews.filter(
        (review) => review.worker_id === reviewing.worker_id,
      );
      expect(rounds).toHaveLength(2);
      expect(rounds[0]?.decision).toBe("changes_requested");
      expect(rounds[0]?.reviewed_commit).not.toBe(reviewing.parent_commit);
      expect(rounds[1]?.reviewed_commit).not.toBe(rounds[0]?.reviewed_commit);
      expect(
        JSON.parse(
          await git(reviewing.worktree_path, [
            "show",
            rounds[1]!.reviewed_commit + ":model.json",
          ]),
        ),
      ).toMatchObject({ review_fix: true });
      expect(rounds[1]?.status).toBe(
        status === "stopped" ? "interrupted" : "running",
      );
      const [firstRound, secondRound] = await Promise.all(
        rounds.map((review) =>
          sessionLog(connection, "review:" + review.review_id),
        ),
      );
      expect(firstRound!.path).not.toBe(secondRound!.path);
      expect(JSON.stringify(firstRound!.entries)).toContain(
        "Padding tokens must be excluded",
      );
      expect(JSON.stringify(secondRound!.entries)).toContain(
        "checking the revised padding mask",
      );
      if (status !== "stopped") {
        expect(
          data.workers.filter((worker) => !TERMINAL_WORKERS.has(worker.status)),
        ).toHaveLength(4);
        const apiError = data.workers.find(
          (worker) => worker.status === "api_error",
        )!;
        expect(apiError.last_error?.message).toContain("429");
        expect(data.evaluations).toContainEqual(
          expect.objectContaining({
            worker_id: apiError.worker_id,
            status: "succeeded",
          }),
        );
        const errorSession = await liveConversation(
          connection,
          apiError.worker_id,
        );
        expect(errorSession.reset?.cwd).toBe(apiError.worktree_path);
        expect(errorSession.reset?.display.response_speed).toBeNull();
      }

      if (status === "running") {
        const targets = [
          ...data.workers.map((worker) => worker.worker_id),
          ...data.reviews.map((review) => "review:" + review.review_id),
        ];
        for (const target of targets) {
          const log = await sessionLog(connection, target);
          const messages = recordedMessages(log);
          expect(messages.length, target).toBeGreaterThanOrEqual(7);
          expect(
            recordedToolCalls(log).map(({ name }) => name),
            target,
          ).toContain("read");
          const worker = data.workers.find((item) => item.worker_id === target);
          if (
            worker?.status === "completed" ||
            worker?.status === "abandoned"
          ) {
            const replies = messages.flatMap((message) =>
              message.role === "toolResult" &&
              message.toolName === "complete_worker"
                ? message.content.flatMap((part) =>
                    part.type === "text" ? [JSON.parse(part.text)] : [],
                  )
                : [],
            );
            expect(replies, target).toEqual([
              {
                worker_id: target,
                branch: worker.branch,
                worktree_path: worker.worktree_path,
                experiment_path: worker.experiment_path,
                final_commit: worker.final_commit,
                status: worker.status,
                report_path: `evo-${target}/report.md`,
                result_path:
                  worker.status === "completed"
                    ? `evo-${target}/result.json`
                    : null,
                result: worker.result,
              },
            ]);
          }
        }

        const reviewingLog = await sessionLog(connection, reviewing.worker_id);
        const requests = recordedToolCalls(reviewingLog).filter(
          ({ name }) => name === "request_review",
        );
        expect(requests).toHaveLength(2);
        expect(
          (await liveConversation(connection, reviewing.worker_id)).reset
            ?.pending_tool_calls,
        ).toEqual([requests[1]!.id]);
        expect(recordedMessages(reviewingLog)).toContainEqual(
          expect.objectContaining({
            role: "toolResult",
            toolCallId: requests[0]!.id,
            isError: false,
            content: [
              {
                type: "text",
                text: expect.stringMatching(
                  /Reviewer's feedback:\n<reviewer_feedback>\n[\s\S]+\n<\/reviewer_feedback>$/,
                ),
              },
            ],
          }),
        );
        expect(recordedMessages(reviewingLog)).not.toContainEqual(
          expect.objectContaining({ toolCallId: requests[1]!.id }),
        );

        const tiled = data.workers.find(
          (worker) =>
            worker.description ===
            "Pack projection weights into contiguous tiles",
        )!;
        const tiledReviews = data.reviews.filter(
          (review) => review.worker_id === tiled.worker_id,
        );
        expect(tiledReviews.map(({ decision }) => decision)).toEqual([
          "changes_requested",
          "changes_requested",
          "approved",
        ]);
        expect(
          new Set(tiledReviews.map(({ reviewed_commit }) => reviewed_commit))
            .size,
        ).toBe(3);
        const tiledHistory = await sessionLog(connection, tiled.worker_id);
        const tiledContext = await sessionLog(
          connection,
          tiled.worker_id,
          undefined,
          "context",
        );
        expect(JSON.stringify(tiledHistory.entries)).toContain(
          "I prepared the implementation plan.",
        );
        expect(JSON.stringify(tiledContext.entries)).not.toContain(
          "I prepared the implementation plan.",
        );
        expect(tiledContext.entries).toContainEqual(
          expect.objectContaining({ type: "compaction" }),
        );

        const failedRun = data.workers.find(
          (worker) =>
            worker.description ===
            "Benchmark a speculative fused attention kernel",
        )!;
        const runErrorLog = await sessionLog(connection, failedRun.worker_id);
        const runErrorCall = recordedToolCalls(runErrorLog).find(
          ({ name }) => name === "background_bash",
        );
        expect(runErrorCall?.arguments).toMatchObject({
          evaluation: true,
          wait: null,
          command: expect.stringContaining("run-1"),
        });
        const failedEvaluation = data.evaluations.find(
          (run) =>
            run.worker_id === failedRun.worker_id && run.status === "failed",
        )!;
        expect(failedEvaluation.metrics).toBeNull();
        expect(recordedMessages(runErrorLog)).toContainEqual(
          expect.objectContaining({
            role: "toolResult",
            toolCallId: runErrorCall!.id,
            isError: true,
            content: [
              {
                type: "text",
                text: expect.stringContaining(
                  `Experiment directory: ${failedEvaluation.output_directory}`,
                ),
              },
            ],
          }),
        );
        const remapped = data.workers.find(
          (worker) =>
            worker.description === "Try validation-time token remapping",
        )!;
        expect(remapped.status).toBe("abandoned");
        expect(
          data.evaluations.some(
            ({ worker_id }) => worker_id === remapped.worker_id,
          ),
        ).toBe(false);

        const failed = data.workers.find(
          (worker) =>
            worker.description === "Benchmark the low-memory attention kernel",
        )!;
        const store = new Store(join(runtimeDirectory, "state.sqlite"));
        try {
          const researchId = data.research.research_id;
          const events = store.events(researchId, 0);
          const failedHistory = events
            .filter(
              (event) => event.effects.worker?.entity_id === failed.worker_id,
            )
            .map(
              (event) =>
                store
                  .snapshot(researchId, event.seq)
                  .workers.find(
                    (worker) => worker.worker_id === failed.worker_id,
                  )?.status,
            );
          expect(new Set(failedHistory)).toEqual(
            new Set(["running", "reviewing", "evaluating", "failed"]),
          );
          expect(failed.result).toBeNull();
          expect(data.evaluations).toContainEqual(
            expect.objectContaining({
              worker_id: failed.worker_id,
              status: "succeeded",
            }),
          );

          const reviewedWorker = later!.worker_id;
          const completion = events.find(
            (event) =>
              event.effects.worker?.entity_id === reviewedWorker &&
              event.effects.worker.changes.some(
                (change) =>
                  change.operation === "set" &&
                  change.path[0] === "status" &&
                  change.value === "completed",
              ),
          )!;
          const runs = store
            .snapshot(researchId, completion.seq)
            .evaluations.filter((run) => run.worker_id === reviewedWorker);
          const firstRunEvent = events.find(
            (event) =>
              event.effects.evaluation?.entity_id === runs[0]?.evaluation_id,
          )!;
          const starting = store.snapshot(researchId, firstRunEvent.seq);
          expect(
            starting.evaluations.find(
              (run) => run.evaluation_id === runs[0]!.evaluation_id,
            ),
          ).toMatchObject({
            status: "starting",
            metrics: null,
            output_commit: null,
            finished_at: null,
          });
          expect(
            starting.workers.find(
              (worker) => worker.worker_id === reviewedWorker,
            )?.status,
          ).toBe("evaluating");
          const ended = events.find(
            (event) =>
              event.type === "evaluation_finished" &&
              event.effects.evaluation?.entity_id === runs[0]!.evaluation_id,
          )!;
          expect(
            store
              .snapshot(researchId, ended.seq)
              .workers.find((worker) => worker.worker_id === reviewedWorker)
              ?.status,
          ).toBe("running");
          expect(
            store.snapshot(researchId, firstRunEvent.seq).reviews,
          ).toContainEqual(later);
          expect(runs.map((run) => run.status)).toEqual([
            "failed",
            "succeeded",
            "succeeded",
          ]);
          for (const run of runs) {
            expect(run.output_commit).toMatch(/^[a-f0-9]{40}$/);
            expect(
              (await artifact("log", run.evaluation_id, completion.seq)).text,
            ).toContain("run-" + run.run_number);
          }
          expect(
            runs.every((run) => run.code_commit === later!.reviewed_commit),
          ).toBe(true);

          const duringEvaluation = await sessionLog(
            connection,
            reviewedWorker,
            firstRunEvent.seq,
          );
          expect(duringEvaluation.path).toBeTruthy();
          expect(JSON.stringify(duringEvaluation.entries)).toContain(
            "I prepared the implementation",
          );
          expect(JSON.stringify(duringEvaluation.entries)).not.toContain(
            "I recorded the final comparison",
          );
          const queuedRun = recordedToolCalls(duringEvaluation).find(
            ({ name }) => name === "background_bash",
          );
          expect(queuedRun?.arguments).toMatchObject({ evaluation: true });
          expect(recordedMessages(duringEvaluation)).not.toContainEqual(
            expect.objectContaining({ toolCallId: queuedRun!.id }),
          );
          const afterEvaluation = await sessionLog(
            connection,
            reviewedWorker,
            ended.seq,
          );
          expect(recordedMessages(afterEvaluation)).toContainEqual(
            expect.objectContaining({
              toolCallId: queuedRun!.id,
              isError: true,
            }),
          );
          expect(
            JSON.stringify(
              (await sessionLog(connection, reviewedWorker, completion.seq))
                .entries,
            ),
          ).toContain("I recorded the final comparison");
        } finally {
          store.close();
        }
      }
    } finally {
      await Promise.all([close(), close()]);
    }
    expect(existsSync(runtimeDirectory)).toBe(false);
  },
);

it("reuses fixture evidence with isolated run state and invalidates an older cache key", async () => {
  const log: string[] = [];
  const options = {
    ui: "tui",
    status: "running",
    cacheDirectory,
    report: (message: string) => log.push(message),
  } as const;
  const first = await startFixture(options);
  try {
    await command(first.connection, "message", {
      text: "Only this preview receives the message",
      mode: "queue",
    });
    const repeated = await startFixture({ ...options, status: "paused" });
    try {
      expect(log.at(-1)).toMatch(/Using cached fixture/);
      const [original, paused] = await Promise.all([
        snapshot(first.connection),
        snapshot(repeated.connection),
      ]);
      expect(repeated.runtimeDirectory).not.toBe(first.runtimeDirectory);
      expect(paused.research.directory).toBe(original.research.directory);
      expect(repeated.connection.token).not.toBe(first.connection.token);
      expect(original.research.status).toBe("running");
      expect(paused.research.status).toBe("paused");
      expect(original.messages).toHaveLength(1);
      expect(paused.messages).toHaveLength(0);
      expect(paused.research.researcher_session).toEqual(
        original.research.researcher_session,
      );
      const originalAge =
        original.workers[0]!.created_at - original.research.created_at;
      expect(paused.research.created_at).toBeGreaterThan(
        original.research.created_at,
      );
      expect(paused.workers[0]!.created_at - paused.research.created_at).toBe(
        originalAge,
      );
      const before = await get<typeof paused>(
        repeated.connection,
        "/api/snapshot?as_of=1",
      );
      expect(before.research.directory).toBe(paused.research.directory);
      expect(before.research.created_at).toBe(paused.research.created_at);
      expect(before.workers).toHaveLength(0);
      const store = new Store(join(repeated.runtimeDirectory, "state.sqlite"));
      try {
        const id = paused.research.research_id;
        const current = store.snapshot(id);
        const replay = new SnapshotReplay(id).read(store, current.as_of_seq);
        for (const key of [
          "research",
          "workers",
          "reviews",
          "evaluations",
          "messages",
          "task",
        ] as const)
          expect(replay[key], key).toEqual(current[key]);
      } finally {
        store.close();
      }
    } finally {
      await repeated.close();
    }

    const pointer = join(cacheDirectory, "standard", "current.json");
    const older = JSON.parse(await readFile(pointer, "utf8"));
    await writeFile(pointer, JSON.stringify({ ...older, key: "stale" }));
    const regenerated = await startFixture(options);
    try {
      expect(log.at(-1)).toMatch(/Preparing the fixture/);
      expect(
        regenerated.connection.research.researcher_session?.file_path,
      ).not.toBe(first.connection.research.researcher_session?.file_path);
      // An open preview can still read the seed it was started from.
      const history = await sessionLog(first.connection, "researcher");
      expect(history.total).toBeGreaterThan(0);
    } finally {
      await regenerated.close();
    }
  } finally {
    await first.close();
  }
});

it("rebuilds a cached fixture when an indexed session is missing", async () => {
  const log: string[] = [];
  const options = {
    ui: "tui",
    status: "running",
    cacheDirectory,
    report: (message: string) => log.push(message),
  } as const;
  const first = await startFixture(options);
  const path = first.connection.research.researcher_session!.file_path;
  await first.close();
  expect(path.startsWith(cacheDirectory)).toBe(true);
  await rm(path);
  log.length = 0;
  const rebuilt = await startFixture(options);
  try {
    expect(log).toContain("Fixture cache could not be read. Rebuilding it.");
    expect(rebuilt.connection.research.researcher_session!.file_path).not.toBe(
      path,
    );
    expect(
      (await sessionLog(rebuilt.connection, "researcher")).total,
    ).toBeGreaterThan(0);
  } finally {
    await rebuilt.close();
  }
});

describe("10,000 Worker TUI fixture", () => {
  let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
  let data: Awaited<ReturnType<typeof snapshot>>;
  let stress: Worker[];

  beforeAll(async () => {
    fixture = await startFixture({
      ui: "tui",
      status: "running",
      size: "10k",
      cacheDirectory,
    });
  }, 300_000); // Cold setup builds Git evidence and SQLite history on disk.

  beforeAll(async () => {
    data = await snapshot(fixture!.connection);
    stress = data.workers.filter((worker) =>
      worker.worker_id.startsWith("load"),
    );
  });

  afterAll(async () => {
    if (!fixture) return;
    await fixture.close();
    expect(existsSync(fixture.runtimeDirectory)).toBe(false);
  });

  it("serves the full population and replays the concurrent launches in order", async () => {
    expect(data.workers).toHaveLength(10_000);
    expect(data.research.worker_launches).toBe(10_000);
    const firstWorkers = data.workers.slice(0, 12);
    const firstCompletion = Math.min(
      ...data.workers.flatMap((worker) =>
        worker.finished_at === null ? [] : [worker.finished_at],
      ),
    );
    expect(
      data.workers.filter((worker) => worker.created_at < firstCompletion),
    ).toHaveLength(12);
    expect(
      firstWorkers.every((worker) => worker.parent_worker_id === null),
    ).toBe(true);
    expect(peakConcurrentWorkers(data.workers)).toBe(12);
    expect(
      firstWorkers.some(
        (worker) => worker.finished_at! > data.workers[12]!.created_at,
      ),
    ).toBe(true);
    expect(
      firstWorkers.some(
        (worker, index) =>
          index > 0 &&
          worker.finished_at! < firstWorkers[index - 1]!.finished_at!,
      ),
    ).toBe(true);
    expect(hasUnevenGaps(firstWorkers.map((worker) => worker.created_at))).toBe(
      true,
    );
    expect(
      hasUnevenGaps(firstWorkers.map((worker) => worker.finished_at!)),
    ).toBe(true);
    expect(data.reviews.length).toBeGreaterThan(9_500);
    expect(data.evaluations.length).toBeGreaterThan(9_500);

    const before = await get<typeof data>(
      fixture!.connection,
      "/api/snapshot?as_of=1",
    );
    expect(before.workers).toHaveLength(0);
    expect(data.timing.recorded_at - before.timing.recorded_at).toBeGreaterThan(
      2 * 24 * 60 * 60 * 1000,
    );
    const store = new Store(join(fixture!.runtimeDirectory, "state.sqlite"));
    try {
      const { research_id } = data.research;
      const launchFrame = store
        .events(research_id, 0, 300)
        .findLast((event) => event.created_at < firstCompletion)!;
      const launched = store.snapshot(research_id, launchFrame.seq).workers;
      expect(
        launched.filter((worker) => !TERMINAL_WORKERS.has(worker.status)),
      ).toHaveLength(12);
      expect(
        launched.every((worker) => !worker.final_commit && !worker.report),
      ).toBe(true);
      const times = store.orm
        .select({ at: researchEvents.created_at })
        .from(researchEvents)
        .orderBy(researchEvents.seq)
        .all();
      expect(
        times.every(({ at }, index) => !index || at >= times[index - 1]!.at),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  it("preserves Worker ancestry and measured trade-offs throughout the history", () => {
    const depths = new Map<string, number>();
    const layers = new Map<number, number>();
    const workers = new Map(
      data.workers.map((worker) => [worker.worker_id, worker]),
    );
    for (const worker of data.workers) {
      const parent = worker.parent_worker_id;
      if (parent) {
        expect(depths.has(parent)).toBe(true);
        expect(workers.get(parent)?.status).toBe("completed");
        expect(worker.parent_commit).toBe(workers.get(parent)?.final_commit);
        expect(workers.get(parent)?.finished_at).toBeLessThan(
          worker.created_at,
        );
      }
      const depth = (parent ? depths.get(parent)! : 0) + 1;
      depths.set(worker.worker_id, depth);
      layers.set(depth, (layers.get(depth) ?? 0) + 1);
    }
    expect(layers.size).toBeGreaterThan(60);
    expect(Math.max(...layers.values())).toBeLessThan(300);

    const points = resultPoints(data);
    const launches = stress.filter((_, index) => index % 137 === 0);
    const frontierParents =
      launches.filter((worker) =>
        paretoFront(
          points.filter((point) => point.accepted_at < worker.created_at),
          data.task.primary,
        ).some((point) => point.id === (worker.parent_worker_id ?? "baseline")),
      ).length / launches.length;
    expect(frontierParents).toBeGreaterThan(0.68);
    expect(frontierParents).toBeLessThan(0.94);
    expect(
      stress.some((worker) => {
        const parent = workers.get(worker.parent_worker_id ?? "");
        return (
          parent && worker.created_at - parent.finished_at! > 6 * 60 * 60 * 1000
        );
      }),
    ).toBe(true);
    expect(
      points.every(
        ({ result }) =>
          Number(result.auxiliary.p95_latency_ms) >= result.primary.latency_ms!,
      ),
    ).toBe(true);
    for (const { key } of data.task.primary) {
      const changes = stress.flatMap((worker) => {
        const parent = workers.get(worker.parent_worker_id ?? "");
        return worker.result && parent?.result
          ? [worker.result.primary[key]! - parent.result.primary[key]!]
          : [];
      });
      expect(
        changes.some((change) => change > 0) &&
          changes.some((change) => change < 0),
      ).toBe(true);
    }

    const benchmark = data.workers.find((worker) => worker.parent_worker_id)!;
    const parent = workers.get(benchmark.parent_worker_id!)!;
    expect(parent.status).toBe("completed");
    expect(parent.finished_at).toBeLessThan(benchmark.created_at);
    expect(parent.result?.auxiliary.p95_latency_ms).toEqual(expect.any(Number));
  });

  it("serves saved Git evidence, Worker details and task-wide queries", async () => {
    expect(data.workers.some((worker) => worker.session && worker.report)).toBe(
      true,
    );
    const completed = stress.filter((worker) => worker.status === "completed");
    expect(
      completed.every(
        (worker) =>
          worker.final_commit &&
          worker.report &&
          worker.result?.selected_runs.length,
      ),
    ).toBe(true);
    const sample = completed.find((worker) =>
      worker.parent_worker_id?.startsWith("load"),
    )!;
    const run = data.evaluations.find(
      (run) => run.worker_id === sample.worker_id,
    )!;
    const review = data.reviews.find(
      (review) => review.worker_id === sample.worker_id,
    )!;
    const repo = data.task.repo;
    expect(run.status).toBe("succeeded");
    expect(review.reviewed_commit).toBe(run.code_commit);
    expect(
      await validateRunOutputCommit(sample, run, run.output_commit!, repo),
    ).toBe(run.code_commit);
    expect(
      (
        await git(repo, [
          "rev-parse",
          run.code_commit + "^",
          runOutputRef(run),
          sample.final_commit + "^",
        ])
      )
        .trim()
        .split("\n"),
    ).toEqual([sample.parent_commit, run.output_commit, run.output_commit]);
    expect(
      await readCommittedText(
        repo,
        run.code_commit,
        experimentRelativePath(sample) + "/assignment.md",
      ),
    ).toBe(sample.assignment.content);
    expect(
      JSON.parse(await readRunFile(repo, sample, run, "metrics.json")),
    ).toEqual(run.metrics);
    const artifact = (worker: Worker, kind: string) =>
      get<{ text: string }>(
        fixture!.connection,
        `/api/artifact?worker=${worker.worker_id}&kind=${kind}`,
      );
    expect((await artifact(sample, "report")).text).toBe(
      sample.report!.content,
    );
    expect(JSON.parse((await artifact(sample, "result")).text)).toEqual(
      sample.result,
    );
    const failed = stress.find((worker) => worker.status === "failed")!;
    expect((await artifact(failed, "log")).text).toContain(
      failed.last_error!.message,
    );
    const abandoned = stress.find((worker) => worker.status === "abandoned")!;
    expect((await artifact(abandoned, "report")).text).toContain(
      "No formal evaluation was run",
    );
    expect(abandoned.result).toBeNull();
    const store = new Store(join(fixture!.runtimeDirectory, "state.sqlite"));
    try {
      const queries = new Queries(store, data.research.research_id);
      for (const [field, $regex] of [
        ["assignment.content", "^# Stress proposal "],
        ["report.content", "completed on the fixed validation split"],
      ] as const) {
        const listed = queries.list({
          status: "completed",
          [field]: { $regex },
        });
        expect(listed.total_workers).toBe(completed.length);
        expect(listed.workers).toHaveLength(30);
      }
      const details = await queries.get(sample.worker_id);
      expect(details.final_commit).toBe(sample.final_commit);
      expect(await git(data.task.repo, ["show", details.assignment!])).toBe(
        sample.assignment.content,
      );
      expect(await git(data.task.repo, ["show", details.report!])).toBe(
        sample.report!.content,
      );
    } finally {
      store.close();
    }
  });

  it("renders the final entry of the full Population in the TUI", () => {
    const tail = populationView({
      snapshot: data,
      rows: data.workers,
      index: data.workers.length - 1,
      width: 120,
      height: 35,
      scroll: 0,
    });
    expect(tail.lines[0]).toContain("10001/10001");
    expect(tail.lines.join("\n")).toContain(data.workers.at(-1)!.description);
  });
});

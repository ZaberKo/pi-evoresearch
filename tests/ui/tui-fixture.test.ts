import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { command, get, sessionLog, snapshot } from "../../src/client.js";
import { startFixture } from "../../src/dev/fixtures.js";
import { Store } from "../../src/store/index.js";
import { liveConversation } from "../../src/ui/remote-session.js";
import { populationView } from "../../src/ui/population.js";
import { aggregateResult } from "../../src/evaluation/result.js";
import { checkBaseline } from "../../src/evaluation/baseline.js";
import { validateWorkerState } from "../../src/evaluation/validation.js";
import { selectResultRuns } from "../../src/evaluation/run-selection.js";
import {
  runOutputRef,
  validateRunOutputCommit,
} from "../../src/evaluation/run-archive.js";
import { git } from "../../src/git.js";
import { TERMINAL_WORKERS } from "../../src/protocol/index.js";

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

it.each(["running", "paused", "stopped"] as const)(
  "serves %s demo data through the TUI's session and input APIs",
  async (status) => {
    const { connection, close } = await startFixture({
      ui: "tui",
      status,
      cacheDirectory,
    });
    try {
      const data = await snapshot(connection);
      expect(data.research.status).toBe(status);
      expect(
        hasUnevenGaps(data.workers.map((worker) => worker.created_at)),
      ).toBe(true);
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
          expect(parent.created_at).toBeLessThan(worker.created_at);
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
      expect(dirname(data.research.directory)).toBe(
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

      const [earlier, later] = data.reviews;
      expect(earlier?.decision).toBe("changes_requested");
      expect(later?.decision).toBe("approved");
      expect(earlier?.worker_id).toBe(later?.worker_id);
      const latest = await sessionLog(
        connection,
        "reviewer:" + later!.worker_id,
      );
      expect(latest.path).toBe(later!.session?.file_path);
      expect(latest.path).not.toBe(earlier!.session?.file_path);
      const completedWorker = data.workers.find(
        (worker) => worker.worker_id === later!.worker_id,
      )!;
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
        const failed = data.workers.find(
          (worker) => worker.status === "failed",
        )!;
        const store = new Store(join(data.research.directory, "state.sqlite"));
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
    expect(existsSync(connection.research.directory)).toBe(false);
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
      expect(paused.research.directory).not.toBe(original.research.directory);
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

it("serves the 10k population and measured history from the shared fixture", async () => {
  const { connection, close } = await startFixture({
    ui: "tui",
    status: "running",
    size: "10k",
    cacheDirectory,
  });
  try {
    const data = await snapshot(connection);
    expect(data.workers).toHaveLength(10_000);
    expect(data.research.worker_launches).toBe(10_000);
    const firstWorkers = data.workers.slice(0, 12);
    expect(hasUnevenGaps(firstWorkers.map((worker) => worker.created_at))).toBe(
      true,
    );
    expect(
      hasUnevenGaps(firstWorkers.map((worker) => worker.finished_at!)),
    ).toBe(true);
    expect(data.reviews.length).toBeGreaterThan(9_500);
    expect(data.evaluations.length).toBeGreaterThan(9_500);
    const depths = new Map<string, number>();
    const layers = new Map<number, number>();
    for (const worker of data.workers) {
      const parent = worker.parent_worker_id;
      if (parent) expect(depths.has(parent)).toBe(true);
      const depth = (parent ? depths.get(parent)! : 0) + 1;
      depths.set(worker.worker_id, depth);
      layers.set(depth, (layers.get(depth) ?? 0) + 1);
    }
    expect(layers.size).toBeGreaterThan(100);
    expect(Math.max(...layers.values())).toBeLessThan(200);
    expect(data.workers.some((worker) => worker.session && worker.report)).toBe(
      true,
    );
    const before = await get<typeof data>(connection, "/api/snapshot?as_of=1");
    expect(before.workers).toHaveLength(0);

    const benchmark = data.workers.find((worker) => worker.parent_worker_id)!;
    const parent = data.workers.find(
      (worker) => worker.worker_id === benchmark.parent_worker_id,
    )!;
    expect(parent.status).toBe("completed");
    expect(parent.finished_at).toBeLessThan(benchmark.created_at);
    expect(parent.result?.auxiliary.p95_latency_ms).toEqual(expect.any(Number));
    expect(data.timing.recorded_at - before.timing.recorded_at).toBeGreaterThan(
      2 * 24 * 60 * 60 * 1000,
    );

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
  } finally {
    await close();
  }
  expect(existsSync(connection.research.directory)).toBe(false);
}, 60_000);

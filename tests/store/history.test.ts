import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import type {
  Research,
  TaskLimits,
  TaskSpec,
  Worker,
} from "../../src/protocol/index.js";
import { queryTools } from "../../src/roles/query-tools.js";
import { Store } from "../../src/store/index.js";
import { MAX_WORKER_LIST_CHARS, Queries } from "../../src/store/queries.js";
import { workerFilter } from "../../src/store/worker-filter.js";
import { experimentRelativePath, workerPaths } from "../../src/worker-paths.js";
import { baselineFixture } from "../support/baseline.js";
const cleanups: (() => void)[] = [];

it("filters literal dotted metric keys and nested auxiliary fields", () => {
  const result = {
    primary: { "mAP@0.5": 0.9, "slope.": 1 },
    auxiliary: {
      "median.ms": 3,
      timings: [{ max: 6 }],
      "notes.summary": ["Reused the cache"],
      notes: { summary: "nested value" },
    },
  };
  expect(
    workerFilter({
      "result.primary.mAP@0.5": { $gte: 0.8 },
      "result.primary.slope.": { $exists: true },
      "result.auxiliary.median.ms": 3,
      "result.auxiliary.timings.max": { $lt: 7 },
      "result.auxiliary.notes.summary": { $regex: "cache" },
    })({ result }),
  ).toBe(true);
});

it("excludes missing, null and nonnumeric metrics from inclusive numeric ranges", () => {
  const matches = workerFilter({ "result.auxiliary.score": { $lte: 1 } });
  const scores = [undefined, null, "1", false, 0, 1, 2];
  expect(
    scores.filter((score) => matches({ result: { auxiliary: { score } } })),
  ).toEqual([0, 1]);
});

it.each([
  [{ "assignment.content": { $regex: 1 } }, "$regex expects a pattern string"],
  [{ "assignment.content": { $regex: "[" } }, "Invalid regular expression"],
  [{ "assignment.content": { $options: "i" } }, "$options must be a string"],
  [
    { "assignment.content": { $regex: "cache", $options: ["i"] } },
    "$options must be a string",
  ],
  [{ "assignment.file_path": { $regex: "test" } }, "Allowed fields"],
])("rejects invalid Worker regex filters %j", (filters, message) => {
  expect(() => workerFilter(filters)).toThrow(message);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "evo-queries-")),
    store = new Store(join(root, "state.db"));
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const task = {
    repo: root,
    primary: [{ key: "loss", direction: "min", description: "" }],
    limits,
  } as TaskSpec;
  const research: Research = {
    baseline: baselineFixture(root),
    research_id: "researchone",
    directory: join(root, ".evoresearch", "researchone"),
    ...researchFixtureDocuments(task),
    config: mergeConfig(),
    status: "running",
    pause_reason: null,
    created_at: 1,
    state_version: 0,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    supervisor_url: null,
    supervisor_instance_id: "instance",
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  };
  store.createResearch(research);
  const add = (number: number, parent: string | null = null) => {
    const worker_id = "w" + number.toString().padStart(3, "0");
    const paths = workerPaths(research.directory, worker_id);
    const worker: Worker = {
      worker_id,
      research_id: research.research_id,
      parent_worker_id: parent,
      parent_commit: "abc",
      status: "completed",
      description: "Explore the assigned research direction",
      assignment: {
        file_path: paths.assignment,
        content: "# test " + number,
      },
      worktree_path: paths.worktree_path,
      branch: paths.branch,
      experiment_path: paths.experiment_path,
      created_at: number,
      finished_at: number + 100,

      final_commit: "abc",
      report: { file_path: paths.report, content: "" },
      result: {
        ...{ primary: { loss: number }, auxiliary: {} },
        selected_runs: [1],
      },
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
    };
    store.mutate(research.research_id, "completed", (m) =>
      store.saveWorker(m, worker),
    );
    return worker;
  };
  return {
    store,
    add,
    queries: new Queries(store, research.research_id),
    research,
  };
}
describe("SQLite historical queries", () => {
  it("lists every Worker status and exposes a result only after completion", async () => {
    const { store, add, queries, research } = fixture();
    const completed = add(1);
    for (const [number, status] of [
      [2, "running"],
      [3, "failed"],
      [4, "queued"],
      [5, "interrupted"],
    ] as const) {
      const worker = add(number);
      store.mutate(research.research_id, "status", (m) =>
        store.saveWorker(m, { ...worker, status }),
      );
    }
    const page = queries.list();
    expect(page.workers.map((worker) => worker.status)).toEqual([
      "interrupted",
      "queued",
      "failed",
      "running",
      "completed",
    ]);
    expect(page.workers.at(-1)).toMatchObject({
      worker_id: completed.worker_id,
      description: completed.description,
      result: completed.result,
    });
    expect(
      page.workers.slice(0, -1).every((worker) => worker.result === null),
    ).toBe(true);
    expect(page.total_workers).toBe(5);
    for (const direction of ["asc", "desc"] as const) {
      const sorted = queries.list(
        {},
        { field: "primary", key: "loss", direction },
      );
      expect(sorted.workers.map((worker) => worker.worker_id)).toEqual([
        "w001",
        "w002",
        "w003",
        "w004",
        "w005",
      ]);
    }
    expect((await queries.get("w002")).result).toBeNull();
    expect(() => queries.list({}, undefined, undefined, 0)).toThrow("limit");
    expect(() => queries.list({ wrong: true } as never)).toThrow("filter");
  });
  it("filters identity, status and precise timestamp ranges without treating null as an earlier end time", () => {
    const { store, add, queries, research } = fixture();
    add(1);
    const failed = add(2, "w001"),
      running = add(3);
    store.mutate(research.research_id, "failed", (m) =>
      store.saveWorker(m, { ...failed, status: "failed" }),
    );
    store.mutate(research.research_id, "running", (m) =>
      store.saveWorker(m, { ...running, status: "running" }),
    );
    expect(
      queries
        .list({
          status: "failed",
          created_at: { $gte: 2, $lt: 3 },
          parent_worker_id: "w001",
        })
        .workers.map((worker) => worker.worker_id),
    ).toEqual(["w002"]);
    expect(
      queries
        .list({ finished_at: { $lt: 200 } })
        .workers.map((worker) => worker.worker_id),
    ).toEqual(["w002", "w001"]);
    expect(
      queries
        .list({ finished_at: null })
        .workers.map((worker) => worker.worker_id),
    ).toEqual(["w003"]);
    expect(
      queries
        .list({ "result.primary.loss": { $gt: 0 } })
        .workers.map((worker) => worker.worker_id),
    ).toEqual(["w001"]);
    expect(
      queries
        .list({ "result.primary.loss": { $lt: 2 } })
        .workers.map((worker) => worker.worker_id),
    ).toEqual(["w001"]);
    expect(
      queries.list({
        $or: [{ status: "running" }, { description: { $eq: "missing" } }],
      }).total_workers,
    ).toBe(1);
    expect(() => queries.list({ finished_at: { $lt: "2026-11-02" } })).toThrow(
      "Unix milliseconds",
    );
  });
  it("isolates pagination between the owner and helpers and releases closed sessions", async () => {
    const { add, queries } = fixture();
    add(1);
    add(2);
    add(3);
    const tool = queryTools(queries).find((t) => t.name === "list_workers")!;
    const call = async (sessionId: string, input: Record<string, unknown>) =>
      (
        await tool.execute("call", input, undefined, undefined, {
          sessionManager: { getSessionId: () => sessionId },
        } as Parameters<ToolDefinition["execute"]>[4])
      ).details as ReturnType<Queries["list"]>;
    const owner = await call("owner", { limit: 1 });
    const helper = await call("helper", { limit: 1 });
    await call("other", { filters: { status: "failed" } });
    expect(
      (await call("owner", { cursor: owner.next_cursor })).workers,
    ).toHaveLength(2);
    await expect(call("helper", { cursor: owner.next_cursor })).rejects.toThrow(
      "expired",
    );
    expect(
      (await call("helper", { cursor: helper.next_cursor })).workers,
    ).toHaveLength(2);
    queries.releaseSession("helper");
    await expect(
      call("helper", { cursor: helper.next_cursor }),
    ).rejects.toThrow("expired");
    await call("owner", {});
    await expect(call("owner", { cursor: owner.next_cursor })).rejects.toThrow(
      "expired",
    );
  });

  it("keeps cursor pages fixed despite new or modified current rows", async () => {
    const { store, add, queries, research } = fixture();
    for (let i = 1; i <= 35; i++) add(i);
    const page = queries.list(
      {},
      { field: "primary", key: "loss", direction: "asc" },
    );
    expect(page.workers).toHaveLength(30);
    expect(JSON.stringify(page)).not.toContain("runner_token");
    expect(JSON.stringify(await queries.get("w001"))).not.toContain(
      "runner_token",
    );
    expect(JSON.stringify(queries.frontier())).not.toContain("runner_token");
    expect(page.total_workers).toBe(35);
    const old = store.worker(research.research_id, "w035");
    store.mutate(research.research_id, "new_metrics", (m) =>
      store.saveWorker(m, {
        ...old,
        result: { primary: { loss: -1 }, auxiliary: {}, selected_runs: [1] },
      }),
    );
    add(0);
    const next = queries.list(
      {},
      { field: "primary", key: "loss", direction: "asc" },
      page.next_cursor!,
    );
    expect(next).not.toHaveProperty("as_of_seq");
    expect(next.total_workers).toBe(35);
    expect(next.workers.map((w) => w.result!.primary.loss)).toEqual([
      31, 32, 33, 34, 35,
    ]);
    const fresh = queries.list(
      {},
      { field: "primary", key: "loss", direction: "asc" },
    );
    expect(fresh.total_workers).toBe(36);
    expect(fresh.workers[0]!.worker_id).toBe("w035");
  });
  it("keeps tie and missing-value ordering across cursor pages", () => {
    const { add, queries, store, research } = fixture();
    const first = add(1);
    const running = add(2);
    add(3);
    store.mutate(research.research_id, "running", (m) =>
      store.saveWorker(m, { ...running, status: "running" }),
    );
    store.mutate(research.research_id, "another_worker", (m) =>
      store.saveWorker(m, { ...first, worker_id: "w001-a" }),
    );
    const filters = { description: { $regex: "Explore" } };
    for (const field of ["created_at", "finished_at", "primary"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        const sort = { field, key: "loss", direction };
        const all = queries.list(filters, sort);
        const first = queries.list(filters, sort, undefined, 1);
        expect(queries.list(filters, sort, first.next_cursor!, 10)).toEqual({
          ...all,
          workers: all.workers.slice(1),
        });
      }
    }
  });
  it("filters recorded assignments by regex across cursor pages", () => {
    const { add, queries, store, research } = fixture();
    add(1);
    add(2);
    const running = add(3);
    store.mutate(research.research_id, "running", (m) =>
      store.saveWorker(m, { ...running, status: "running" }),
    );
    add(4);
    const filters = {
      status: "completed",
      "assignment.content": { $regex: "TEST [123]", $options: "i" },
    };
    const first = queries.list(filters, undefined, undefined, 1);
    expect(first).toMatchObject({
      total_workers: 2,
      workers: [{ worker_id: "w002" }],
    });
    expect(first.next_cursor).not.toBeNull();
    add(12);

    const prepare = vi.spyOn(store.db, "prepare");
    const next = queries.list(
      {
        status: "completed",
        "assignment.content": { $options: "i", $regex: "TEST [123]" },
      },
      undefined,
      first.next_cursor!,
      1,
    );
    expect(next).toMatchObject({
      total_workers: 2,
      workers: [{ worker_id: "w001" }],
      next_cursor: null,
    });
    next.workers[0]!.result!.primary.loss = -1;
    expect(
      queries.list(filters, undefined, first.next_cursor!, 1),
    ).toMatchObject({
      total_workers: 2,
      workers: [{ worker_id: "w001", result: { primary: { loss: 1 } } }],
      next_cursor: null,
    });
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRestore();

    expect(queries.list(filters)).toMatchObject({
      total_workers: 3,
      next_cursor: null,
    });
    expect(() => queries.list(filters, undefined, first.next_cursor!)).toThrow(
      "cursor has expired. Omit cursor",
    );
  });
  it("keeps uncommitted Worker data out of the pagination cache", () => {
    const { add, queries, store, research } = fixture();
    const older = add(1);
    add(2);
    const saveLoss = (mutate: Store["mutate"], loss: number) =>
      mutate(research.research_id, "metrics", (m) =>
        store.saveWorker(m, {
          ...older,
          result: { ...older.result!, primary: { loss } },
        }),
      );
    const first = () => queries.list({}, undefined, undefined, 1).next_cursor!;
    const next = (cursor: string) =>
      queries.list({}, undefined, cursor).workers[0]!.result!.primary.loss;

    const committedCursor = first();
    expect(() =>
      store.batch((mutate) => {
        saveLoss(mutate, 10);
        expect(first).toThrow("requires a committed database read");
        expect(next(committedCursor)).toBe(1);
        throw new Error("Rollback the batch");
      }),
    ).toThrow("Rollback the batch");

    expect(next(committedCursor)).toBe(1);
    saveLoss(store.mutate.bind(store), 20);
    const cursor = first();
    add(3);
    expect(next(cursor)).toBe(20);
  });
  it.each(["auxiliary", "selected_runs", "primary"] as const)(
    "preserves frontier membership when %s exceeds the limit",
    async (oversized) => {
      const { add, queries, store, research } = fixture();
      const worker = add(1);
      store.mutate(research.research_id, "large_result", (m) =>
        store.saveWorker(m, {
          ...worker,
          result: {
            ...worker.result!,
            primary:
              oversized === "primary"
                ? { loss: 0, ["x".repeat(MAX_WORKER_LIST_CHARS)]: 1 }
                : { loss: 0 },
            auxiliary: {
              trace:
                oversized === "auxiliary"
                  ? "x".repeat(MAX_WORKER_LIST_CHARS)
                  : "extra",
            },
            selected_runs:
              oversized === "selected_runs"
                ? Array.from({ length: 100000 }, (_, i) => i + 1)
                : [1],
          },
        }),
      );
      const tool = queryTools(queries).find(
        (t) => t.name === "get_result_frontier",
      )!;
      const page = await tool.execute(
        "frontier",
        {},
        undefined,
        undefined,
        {} as Parameters<ToolDefinition["execute"]>[4],
      );
      expect(page.details).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ worker_id: worker.worker_id }),
        ]),
      });
      const payload = JSON.stringify(page.details);
      expect(payload.length).toBeLessThanOrEqual(MAX_WORKER_LIST_CHARS);
      expect(payload).not.toContain("trace");
      if (oversized === "primary") {
        expect(page.details).toHaveProperty("results_omitted");
        expect(payload).not.toContain('"result":');
      } else {
        expect(payload).toContain('"primary":{"loss":0}');
        expect(page.details).toHaveProperty(
          oversized === "auxiliary" ? "auxiliary_omitted" : "primary_only",
        );
        if (oversized === "auxiliary")
          expect(payload).toContain('"selected_runs":[1]');
        else expect(payload).not.toContain('"selected_runs":');
      }
    },
  );

  it("rejects oversized Worker pages without discarding the pagination snapshot", () => {
    const { add, queries, store, research } = fixture();
    const oversized = add(1);
    const middle = add(2);
    const newer = add(3);
    add(4);
    for (const [worker, length] of [
      [oversized, MAX_WORKER_LIST_CHARS],
      [middle, 260_000],
      [newer, 260_000],
    ] as const) {
      store.mutate(research.research_id, "large_result", (m) =>
        store.saveWorker(m, {
          ...worker,
          result: {
            ...worker.result!,
            auxiliary: { trace: "a".repeat(length) },
          },
        }),
      );
    }
    const first = queries.list({}, undefined, undefined, 1);
    const cursor = first.next_cursor!;
    expect(() => queries.list({}, undefined, cursor, 2)).toThrow(
      /maximum 500000.*same cursor/,
    );
    expect(() => queries.list({ worker_id: oversized.worker_id })).toThrow(
      /Worker w001 alone.*maximum 500000/,
    );
    const second = queries.list({}, undefined, cursor, 1);
    expect(second.workers.map((worker) => worker.worker_id)).toEqual(["w003"]);
    expect(second.total_workers).toBe(4);
  });
  it("counts the full serialized list_workers tool output at the character boundary", async () => {
    const { add, queries, research, store } = fixture();
    const worker = add(1);
    const saveTrace = (trace: string) =>
      store.mutate(research.research_id, "metrics", (m) =>
        store.saveWorker(m, {
          ...worker,
          result: { ...worker.result!, auxiliary: { trace } },
        }),
      );
    saveTrace("");
    const payloadLength =
      MAX_WORKER_LIST_CHARS - JSON.stringify(queries.list()).length;
    // Quotes expand to two characters once the JSON is serialized.
    const trace =
      '"'.repeat(Math.floor(payloadLength / 2)) + "a".repeat(payloadLength % 2);
    const tool = queryTools(queries).find(
      ({ name }) => name === "list_workers",
    )!;
    const call = (id: string) =>
      tool.execute(
        id,
        {},
        undefined,
        undefined,
        {} as Parameters<ToolDefinition["execute"]>[4],
      );
    saveTrace(trace);
    const result = await call("list-at-limit");
    expect(result.content[0]).toMatchObject({ type: "text" });
    expect(
      result.content[0]?.type === "text" && result.content[0].text.length,
    ).toBe(MAX_WORKER_LIST_CHARS);
    saveTrace(trace + "a");
    await expect(call("list-over-limit")).rejects.toThrow(
      /Worker w001 alone.*500001 characters \(maximum 500000\)/,
    );
  });
  it("includes baseline in tied best results without listing it as a Worker", () => {
    const { store, add, queries, research } = fixture();
    const baseline = queries.frontier();
    expect(baseline.items).toHaveLength(1);
    expect(baseline.items[0]).toMatchObject({
      source: "baseline",
      worker_id: null,
      result: { ...{ primary: { loss: 100 } }, selected_runs: [1] },
    });
    expect(baseline.items[0]).not.toHaveProperty("status");
    expect(queries.list().total_workers).toBe(0);
    expect(store.getResearch(research.research_id).worker_launches).toBe(0);
    add(100);
    expect(queries.frontier().items.map((point) => point.worker_id)).toEqual([
      null,
      "w100",
    ]);
    expect(queries.list().total_workers).toBe(1);
    add(1);
    expect(queries.frontier().items.map((point) => point.worker_id)).toEqual([
      "w001",
    ]);
  });

  it("never shares a frontier with a transaction that rolls back", () => {
    const { store, add, queries, research } = fixture();
    const worker = add(2);
    const before = queries.frontier();
    expect(() =>
      store.mutate(research.research_id, "trial", (m) => {
        store.saveWorker(m, { ...worker, result: null, status: "failed" });
        expect(queries.frontier().items[0]!.source).toBe("baseline");
        throw new Error("abort trial");
      }),
    ).toThrow("abort trial");
    expect(queries.frontier()).toEqual(before);
  });

  it("keeps frontier pages ordered when the latest snapshot becomes historical", () => {
    const { store, add, queries, research } = fixture();
    for (let n = 35; n >= 1; n--) {
      const w = add(n);
      store.mutate(research.research_id, "tied", (m) =>
        store.saveWorker(m, {
          ...w,
          result: { primary: { loss: 1 }, auxiliary: {}, selected_runs: [1] },
        }),
      );
    }
    const replay = vi.spyOn(store, "snapshot");
    const first = queries.frontier();
    first.items[0]!.result.primary.loss = 42;
    expect(queries.frontier().items[0]!.result.primary.loss).toBe(1);
    add(0);
    const next = queries.frontier(first.next_cursor!);
    expect(replay).not.toHaveBeenCalled();
    expect(queries.frontier().total).toBe(1);
    // Eviction must not invalidate the old cursor or silently use current data.
    expect(queries.frontier(first.next_cursor!)).toEqual(next);
    expect(replay).toHaveBeenCalledOnce();
    expect(next.as_of_seq).toBe(first.as_of_seq);
    expect([...first.items, ...next.items].map((w) => w.worker_id)).toEqual(
      Array.from(
        { length: 35 },
        (_, i) => "w" + String(i + 1).padStart(3, "0"),
      ),
    );
  });
  it("reads current Git HEAD rather than an old candidate or final commit", async () => {
    const { add, queries } = fixture();
    const worker = add(1);
    mkdirSync(worker.worktree_path, { recursive: true });
    execFileSync("git", ["init", "--quiet", worker.worktree_path]);
    const commit = () =>
      execFileSync("git", [
        "-C",
        worker.worktree_path,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-qm",
        "version",
      ]);
    commit();
    const first = await queries.get(worker.worker_id);
    commit();
    const next = await queries.get(worker.worker_id);
    expect(first.current_commit).not.toBe(next.current_commit);
    expect(next.current_commit).toBe(
      execFileSync("git", ["-C", worker.worktree_path, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    );
    expect(next).not.toHaveProperty("next_cursor");
  });
  it("matches MongoDB-style conditions on result, including auxiliary and arrays", () => {
    const { add, queries, store, research } = fixture();
    const one = add(1);
    add(2);
    add(3);
    add(4);
    store.mutate(research.research_id, "observations", (m) =>
      store.saveWorker(m, {
        ...one,
        result: {
          primary: { loss: 1 },
          auxiliary: { nested: { note: "steady" }, nullable: null },
          selected_runs: [1, 2],
        },
      }),
    );
    expect(
      queries
        .list({
          $and: [
            { "result.primary.loss": { $gte: 2 } },
            { "result.primary.loss": { $lt: 4 } },
          ],
        })
        .workers.map((w) => w.worker_id),
    ).toEqual(["w003", "w002"]);
    expect(
      queries.list({
        $or: [
          { "result.auxiliary.nested.note": "steady" },
          { "result.primary.loss": 4 },
        ],
      }).total_workers,
    ).toBe(2);
    expect(
      queries.list({ "result.selected_runs": { $all: [1, 2], $size: 2 } })
        .workers[0]?.worker_id,
    ).toBe("w001");
    expect(
      queries.list({ "result.auxiliary.nullable": { $exists: true } })
        .total_workers,
    ).toBe(1);
    expect(
      queries.list({ "result.auxiliary.nullable": null }).total_workers,
    ).toBe(4);
    expect(
      queries.list({ "result.primary.loss": { $not: { $gte: 3 } } })
        .total_workers,
    ).toBe(2);
    expect(
      queries.list({ "result.primary.loss": { $in: [1, 4] } }).total_workers,
    ).toBe(2);
    expect(
      queries.list({ "result.auxiliary.nested.note": "' OR 1=1 --" })
        .total_workers,
    ).toBe(0);
    expect(queries.list({ $or: [{ status: "completed" }] }).total_workers).toBe(
      4,
    );
    expect(() => queries.list({ $where: "true" })).toThrow("Worker filters");
    expect(
      queries.list({ "result.primary.loss": { $regex: ".*" } }).total_workers,
    ).toBe(0);
    expect(
      queries.list({ description: { $regex: "^Explore" } }).total_workers,
    ).toBe(4);
  });
  it("separates compact results from file-based detail and latest-run state", async () => {
    const { add, store, queries, research } = fixture();
    add(1);
    add(2, "w001");
    const worker = add(3, "w002");
    const metrics = {
      primary: { loss: 0.4 },
      auxiliary: { note: "two repetitions", seconds: 10 },
    };
    store.mutate(research.research_id, "result", (m) =>
      store.saveWorker(m, {
        ...worker,
        result: { ...metrics, selected_runs: [2, 3] },
      }),
    );
    for (const number of [2, 3, 4]) {
      store.mutate(research.research_id, "measurement", (m) =>
        store.saveEvaluation(m, {
          evaluation_id: "run-" + number,
          research_id: research.research_id,
          worker_id: worker.worker_id,
          run_number: number,
          output_directory: join(
            worker.worktree_path,
            experimentRelativePath(worker),
            "run-" + number,
          ),
          code_commit: "measured-code",
          output_commit: null,
          archive_error: null,

          command: "evaluate",
          status: number === 4 ? "failed" : "succeeded",
          created_at: number,
          finished_at: number + 1,
          pid: null,
          process_start_identity: null,
          exit_code: number === 4 ? 1 : 0,
          metrics:
            number === 4
              ? null
              : { primary: { loss: number === 2 ? 0.3 : 0.5 }, auxiliary: {} },
          log_path: join(
            worker.experiment_path,
            "run-" + number,
            "execution.log",
          ),

          error: number === 4 ? "Process exited with 1" : null,
        }),
      );
    }
    const summary = queries.list({ "result.primary.loss": 0.4 }).workers[0]!;
    expect(summary).toMatchObject({
      worker_id: "w003",
      description: worker.description,
      result: { ...metrics, selected_runs: [2, 3] },
    });
    const detail = await queries.get("w003");
    expect(detail).toEqual({
      worker_id: summary.worker_id,
      description: summary.description,
      result: summary.result,
      status: "completed",
      ancestor_ids: ["w001", "w002"],
      parent_commit: "abc",
      current_commit: null,
      final_commit: worker.final_commit,
      branch: worker.branch,
      worktree: null,
      experiment: null,
      assignment: `${worker.final_commit}:${worker.branch}/assignment.md`,
      report: `${worker.final_commit}:${worker.branch}/report.md`,
      latest_run: { run_number: 4, status: "failed" },
      runs: [2, 3, 4].map((number) => ({
        run_number: number,
        status: number === 4 ? "failed" : "succeeded",
        code_commit: "measured-code",
        output_commit: null,
        archive_error: null,
      })),
      last_error: null,
    });
    expect((await queries.get("w001")).ancestor_ids).toEqual([]);
    // An unfinished Worker never exposes a staged completion result.
    store.mutate(research.research_id, "running", (m) =>
      store.saveWorker(m, {
        ...worker,
        status: "running",
        finished_at: null,
      }),
    );
    expect((await queries.get("w003")).result).toBeNull();
    expect(queries.list({ "result.primary.loss": 0.4 }).workers).toEqual([]);
  });
  it("rejects missing or cyclic ancestry instead of returning a partial chain", async () => {
    const { add, queries } = fixture();
    add(1, "missing");
    await expect(queries.get("w001")).rejects.toThrow("missing parent");
    const cyclic = fixture();
    cyclic.add(1, "w002");
    cyclic.add(2, "w001");
    await expect(cyclic.queries.get("w001")).rejects.toThrow("cycle");
  });
  it("accepts reordered filter keys in the same cursor query", () => {
    const { add, queries } = fixture();
    for (let n = 1; n <= 3; n++) add(n);
    const filters = {
      "result.primary.loss": { $gt: 0, $lt: 4 },
      "result.selected_runs": { $size: 1 },
    };
    const page = queries.list(filters, { field: "created_at" }, undefined, 1);
    const second = queries.list(
      {
        "result.selected_runs": { $size: 1 },
        "result.primary.loss": { $lt: 4, $gt: 0 },
      },
      { direction: "desc", field: "created_at" },
      page.next_cursor!,
      1,
    );
    expect(second.workers[0]?.worker_id).toBe("w002");
    expect(
      queries.list(filters, undefined, second.next_cursor!, 1).workers[0]
        ?.worker_id,
    ).toBe("w001");

    const fresh = queries.list(filters, undefined, undefined, 1);
    expect(() => queries.list(filters, undefined, page.next_cursor!)).toThrow(
      "cursor has expired. Omit cursor",
    );
    expect(queries.list(filters, undefined, fresh.next_cursor!, 1)).toEqual(
      expect.objectContaining({ workers: second.workers, total_workers: 3 }),
    );
  });
  it("rejects malformed cursors, query reuse and malformed filters", () => {
    const { store, add, queries } = fixture();
    for (let i = 1; i <= 31; i++) add(i);
    const cursor = queries.list().next_cursor!;
    expect(store.metadata("cursor_key")).toBeUndefined();
    const position = JSON.parse(Buffer.from(cursor, "base64url").toString());
    for (const offset of [-1, 0, 31, 1.5]) {
      const invalid = Buffer.from(
        JSON.stringify({ ...position, offset }),
      ).toString("base64url");
      expect(() => queries.list({}, undefined, invalid)).toThrow(
        "Invalid cursor",
      );
    }

    expect(() => queries.list({}, undefined, cursor + "é")).toThrow(
      "Invalid cursor",
    );
    expect(() => queries.list({}, undefined, cursor + ".ignored")).toThrow();
    expect(() => queries.list({}, undefined, cursor.slice(0, -4))).toThrow();
    expect(() =>
      queries.list({ "result.primary.loss": 100 }, undefined, cursor),
    ).toThrow("Cursor belongs to a different query");
    expect(() =>
      queries.list({}, { field: "created_at", direction: "asc" }, cursor),
    ).toThrow("Cursor belongs to a different query");
    expect(() =>
      queries.list({ unknown_field: "completed" } as never),
    ).toThrow();
    expect(() =>
      queries.list({ "result.primary.loss": { $bad: 1 } } as never),
    ).toThrow();
  });
});

it("query tools return actionable errors and accept corrected calls", async () => {
  const f = fixture();
  const reported = f.add(1);
  const running = f.add(2);
  f.store.mutate(f.research.research_id, "worker_changed", (m) =>
    f.store.saveWorker(m, {
      ...reported,
      report: {
        file_path: join(reported.experiment_path, "report.md"),
        content: "Verified cache savings",
      },
    }),
  );
  f.store.mutate(f.research.research_id, "worker_changed", (m) =>
    f.store.saveWorker(m, { ...running, status: "running", report: null }),
  );
  const tools = queryTools(new Queries(f.store, f.research.research_id));
  const call = (name: string, input: Record<string, unknown>) =>
    tools
      .find((t) => t.name === name)!
      .execute(
        "test",
        input,
        undefined,
        undefined,
        {} as Parameters<ToolDefinition["execute"]>[4],
      );
  await expect(
    call("list_workers", { sort: { field: "primary", key: "typo" } }),
  ).rejects.toThrow("Use one of: loss");
  await expect(call("get_worker", { worker_id: "missing" })).rejects.toThrow(
    "Unknown worker",
  );
  await expect(
    call("get_result_frontier", { cursor: "broken" }),
  ).rejects.toThrow("omit cursor to start a fresh query");
  await expect(
    call("list_workers", {
      filters: { "result.primary.loss": { $bad: 1 } },
    }),
  ).rejects.toThrow("Invalid Worker filters");
  const listed = await call("list_workers", {
    filters: {
      status: "completed",
      "assignment.content": { $regex: "TEST 1", $options: "i" },
    },
    sort: { field: "primary", key: "loss" },
  });
  expect(listed.details).toMatchObject({
    workers: [{ worker_id: "w001" }],
    total_workers: 1,
  });
  expect(JSON.stringify(listed)).not.toContain("# test 1");
  const reports = await call("list_workers", {
    filters: { "report.content": { $regex: "CACHE SAVINGS", $options: "i" } },
  });
  expect(reports.details).toMatchObject({
    workers: [{ worker_id: "w001" }],
    total_workers: 1,
  });
  const detail = await call("get_worker", { worker_id: "w001" });
  expect(JSON.stringify(detail)).toContain('"worker_id":"w001"');
  expect(JSON.stringify(await call("get_result_frontier", {}))).toContain(
    "w001",
  );
});

it("reads ordinary list/detail directly from current tables without reading events", async () => {
  const { store, add, queries } = fixture();
  const worker = add(1);
  const spy = vi.spyOn(store.db, "prepare");
  expect(queries.list().workers[0]?.worker_id).toBe(worker.worker_id);
  expect((await queries.get(worker.worker_id)).assignment).toEqual(
    `${worker.final_commit}:${worker.branch}/assignment.md`,
  );
  expect(
    spy.mock.calls.some(([sql]) =>
      /\b(?:FROM|JOIN)\s+["`]?events\b/i.test(sql),
    ),
  ).toBe(false);
  spy.mockRestore();
});

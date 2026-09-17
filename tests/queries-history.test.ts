import { queryTools } from "../src/roles/query-tools.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { Queries } from "../src/store/queries.js";
import { mergeConfig } from "../src/config/index.js";
import type {
  Research,
  Worker,
  TaskSpec,
  TaskLimits,
  Review,
  Evaluation,
} from "../src/protocol/index.js";
const cleanups: (() => void)[] = [];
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
    max_workers: null,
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
    directory: root,
    task,
    config: mergeConfig(),
    status: "running",
    pause_reason: null,
    created_at: 1,
    state_seq: 0,
    accepted_proposals: 0,
    researcher_epoch: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    address: null,
    instance_id: "instance",
    owner_pid: null,
    owner_start: null,
    last_error: null,
  };
  store.createResearch(research);
  const add = (number: number, parent: string | null = null) => {
    const worker: Worker = {
      worker_id: "w" + number.toString().padStart(3, "0"),
      research_id: research.research_id,
      parent_worker_id: parent,
      parent_commit: "abc",
      status: "completed",
      assignment: "# test " + number,
      assignment_hash: String(number),
      assignment_title: "test " + number,
      worktree: join(root, "w" + number),
      branch: "w" + number,
      record_directory: "evo-w" + number,
      created_at: number,
      completed_at: number + 100,
      completed_seq: store.getResearch(research.research_id).state_seq + 1,
      final_commit: "abc",
      candidate_commit: "abc",
      code_hash: "x",
      report_path: "report.md",
      metrics: { primary: { loss: number }, auxiliary: {} },
      session: null,
      source: {
        session: null,
        state_seq: 1,
        assignment_hash: "x",
        config: research.config.effective,
      },
      error: null,
      runner_token: "secret",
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
  it("returns small grouped summaries and fixes latest-run data to the pagination history", () => {
    const { store, add, queries, research } = fixture();
    add(1);
    const w = add(2);
    add(3);
    const e = {
      evaluation_id: "run-one",
      research_id: research.research_id,
      worker_id: w.worker_id,
      run_number: 1,
      candidate_commit: "a".repeat(40),
      status: "running",
      created_at: 1,
    } as Evaluation;
    store.mutate(research.research_id, "running", (m) =>
      store.saveEvaluation(m, e),
    );
    const sort = { field: "created_at", direction: "asc" } as const;
    const page = queries.list({}, sort, undefined, 1);
    expect(Object.keys(page.items[0]!).sort()).toEqual([
      "git",
      "latest_run",
      "parent_worker_id",
      "result",
      "status",
      "title",
      "worker_id",
    ]);
    expect(page.items[0]!.git.worktree).toBeTruthy();
    expect(page.items[0]!.latest_run).toBeNull();
    store.mutate(research.research_id, "next-run", (m) =>
      store.saveEvaluation(m, {
        ...e,
        evaluation_id: "run-two",
        run_number: 2,
      }),
    );
    store.mutate(research.research_id, "late-old-event", (m) =>
      store.saveEvaluation(m, { ...e, status: "failed" }),
    );
    const next = queries.list({}, sort, page.next_cursor!, 1);
    expect(next.items[0]!.latest_run).toEqual({
      number: 1,
      status: "running",
      commit: e.candidate_commit,
    });
    expect(
      queries.list({}, sort, undefined, 3).items[1]!.latest_run?.number,
    ).toBe(2);
    expect(queries.get(w.worker_id).worker).not.toHaveProperty("source");
    expect(() => queries.list({}, sort, undefined, 0)).toThrow("limit");
    expect(() => queries.list({ wrong: true } as never)).toThrow("filter");
  });
  it("keeps cursor pages fixed despite new or modified current rows", () => {
    const { store, add, queries, research } = fixture();
    for (let i = 1; i <= 35; i++) add(i);
    const page = queries.list(
      {},
      { field: "primary", key: "loss", direction: "asc" },
    );
    expect(page.items).toHaveLength(30);
    expect(JSON.stringify(page)).not.toContain("runner_token");
    expect(JSON.stringify(queries.get("w001"))).not.toContain("runner_token");
    expect(JSON.stringify(queries.frontier())).not.toContain("runner_token");
    expect(page.total).toBe(35);
    const old = store.worker(research.research_id, "w035");
    store.mutate(research.research_id, "new_metrics", (m) =>
      store.saveWorker(m, {
        ...old,
        metrics: { primary: { loss: -1 }, auxiliary: {} },
      }),
    );
    add(0);
    const next = queries.list(
      {},
      { field: "primary", key: "loss", direction: "asc" },
      page.next_cursor!,
    );
    expect(next.as_of_seq).toBe(page.as_of_seq);
    expect(next.total).toBe(35);
    expect(next.items.map((w) => w.result!.primary.loss)).toEqual([
      31, 32, 33, 34, 35,
    ]);
    expect(
      queries.list({}, { field: "primary", key: "loss", direction: "asc" })
        .items[0]!.worker_id,
    ).toBe("w035");
  });
  it("includes baseline in tied best results without listing it as a Worker", () => {
    const { store, add, queries, research } = fixture();
    const baseline = queries.frontier();
    expect(baseline.items).toHaveLength(1);
    expect(baseline.items[0]).toMatchObject({
      source: "baseline",
      worker_id: null,
      metrics: { primary: { loss: 100 } },
    });
    expect(baseline.items[0]).not.toHaveProperty("status");
    expect(queries.list().total).toBe(0);
    expect(store.getResearch(research.research_id).accepted_proposals).toBe(0);
    add(100);
    expect(queries.frontier().items.map((point) => point.worker_id)).toEqual([
      null,
      "w100",
    ]);
    expect(queries.list().total).toBe(1);
    add(1);
    expect(queries.frontier().items.map((point) => point.worker_id)).toEqual([
      "w001",
    ]);
  });

  it("keeps frontier pages ordered when the latest snapshot becomes historical", () => {
    const { store, add, queries, research } = fixture();
    for (let n = 35; n >= 1; n--) {
      const w = add(n);
      store.mutate(research.research_id, "tied", (m) =>
        store.saveWorker(m, {
          ...w,
          metrics: { primary: { loss: 1 }, auxiliary: {} },
        }),
      );
    }
    const first = queries.frontier();
    add(0);
    const next = queries.frontier(first.next_cursor!);
    expect(next.as_of_seq).toBe(first.as_of_seq);
    expect([...first.items, ...next.items].map((w) => w.worker_id)).toEqual(
      Array.from(
        { length: 35 },
        (_, i) => "w" + String(i + 1).padStart(3, "0"),
      ),
    );
  });
  it("returns each detail record once and keeps mixed pages fixed", () => {
    const { store, add, queries, research } = fixture();
    const worker = add(1);
    const addRecord = (n: number) => {
      const common = {
        research_id: research.research_id,
        worker_id: worker.worker_id,
        candidate_commit: "abc",
        code_hash: "x",
        created_at: n,
      };
      store.mutate(research.research_id, "record", (m) => {
        if (n % 2) {
          const review: Review = {
            ...common,
            review_id: "review-" + n,
            verdict: "pass",
            feedback: "Checked",
            session: null,
          };
          store.saveReview(m, review);
        } else {
          const evaluation: Evaluation = {
            ...common,
            evaluation_id: "evaluation-" + n,
            run_number: n / 2,
            output_directory: "run-" + n,
            command: "test",
            status: "succeeded",
            ended_at: n,
            pid: null,
            process_start: null,
            exit_code: 0,
            metrics: worker.metrics,
            log_path: "log-" + n,
            error: null,
          };
          store.saveEvaluation(m, evaluation);
        }
      });
    };
    for (let n = 1; n <= 35; n++) addRecord(n);
    const first = queries.get(worker.worker_id);
    expect(first.items).toHaveLength(30);
    expect(first).not.toHaveProperty("reviews");
    expect(first).not.toHaveProperty("evaluations");
    addRecord(36);
    const next = queries.get(worker.worker_id, undefined, first.next_cursor!);
    expect(next.as_of_seq).toBe(first.as_of_seq);
    expect(next.total).toBe(35);
    expect(next.next_cursor).toBeNull();
    const records = [...first.items, ...next.items];
    expect(records.map((item) => item.record.created_at)).toEqual(
      Array.from({ length: 35 }, (_, i) => i + 1),
    );
    expect(records.map((item) => item.kind)).toEqual(
      Array.from({ length: 35 }, (_, i) => (i % 2 ? "evaluation" : "review")),
    );
    expect(queries.get(worker.worker_id).total).toBe(36);
  });
  it("filters descendants, null parents, text and objectives in SQL", () => {
    const { add, queries } = fixture();
    add(1);
    add(2, "w001");
    add(3, "w002");
    add(4);
    expect(
      queries
        .list(
          {
            ancestor_worker_id: "w001",
            primary: [{ key: "loss", op: "gte", value: 2 }],
          },
          { field: "primary", key: "loss", direction: "desc" },
        )
        .items.map((w) => w.worker_id),
    ).toEqual(["w003", "w002"]);
    expect(
      queries.list({ parent_worker_id: null }).items.map((w) => w.worker_id),
    ).toEqual(["w004", "w001"]);
    expect(
      queries.list({ text: "TEST 2" }).items.map((w) => w.worker_id),
    ).toEqual(["w002"]);
    expect(queries.list({ status: [] }).total).toBe(0);
  });
  it("rejects cursor suffixes, tampering, query reuse and malformed filters", () => {
    const { add, queries } = fixture();
    for (let i = 1; i <= 31; i++) add(i);
    const cursor = queries.list().next_cursor!;
    expect(() => queries.list({}, undefined, cursor + ".ignored")).toThrow();
    expect(() =>
      queries.list({}, undefined, cursor.slice(0, -1) + "X"),
    ).toThrow();
    expect(() =>
      queries.list({ text: "another" }, undefined, cursor),
    ).toThrow();
    expect(() => queries.list({ status: "completed" } as never)).toThrow();
    expect(() => queries.list({ primary: [null] } as never)).toThrow();
    expect(() => queries.get("w001", 0)).toThrow();
  });
});

it("query tools return actionable errors and accept corrected calls", async () => {
  const f = fixture();
  f.add(1);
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
    "Use list_workers to find an ID",
  );
  await expect(
    call("get_result_frontier", { cursor: "broken" }),
  ).rejects.toThrow("omit cursor to start a fresh query");
  await expect(
    call("list_workers", {
      filters: { primary: [{ key: "loss", op: "bad", value: 1 }] },
    }),
  ).rejects.toThrow("op lt/lte/eq/gte/gt");
  const listed = await call("list_workers", {
    sort: { field: "primary", key: "loss" },
  });
  expect(JSON.stringify(listed)).toContain("w001");
  const detail = await call("get_worker", { worker_id: "w001" });
  expect(JSON.stringify(detail)).toContain('"worker_id":"w001"');
  expect(JSON.stringify(await call("get_result_frontier", {}))).toContain(
    "w001",
  );
});

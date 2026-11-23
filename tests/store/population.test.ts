import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Store } from "../../src/store/index.js";
import { Queries } from "../../src/store/queries.js";
import { PopulationReader } from "../../src/store/population.js";
import { researchFixture, workerFixture } from "../support/research.js";

it("keeps fork ancestry read-only and scopes Worker queries to one branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-fork-"));
  const store = new Store(join(root, "state.sqlite"));
  try {
    const add = (
      id: string,
      options: {
        parentResearchId?: string;
        loss?: number;
        running?: boolean;
      } = {},
    ) => {
      const { parentResearchId, loss, running } = options;
      const research = researchFixture(root, id);
      store.createResearch(research, { parentResearchId });
      const worker = {
        ...workerFixture(research, id + "-worker"),
        created_at: id.charCodeAt(0),
        parent_worker_id: parentResearchId
          ? parentResearchId + "-worker"
          : null,
        status:
          loss === undefined ? ("failed" as const) : ("completed" as const),
        final_commit: loss === undefined ? null : research.baseline.commit,
        result:
          loss === undefined
            ? null
            : {
                primary: { loss },
                auxiliary: { observation: [null] },
                selected_runs: [1],
              },
      };
      store.mutate(id, "worker_finished", (m) => store.saveWorker(m, worker));
      if (!running)
        store.mutate(id, "supervisor_closed", (m) => {
          m.research.status = "stopped";
          m.research.researcher_status = "stopped";
        });
      return worker;
    };
    const a = add("a", { loss: 1 });
    const before = store.snapshot("a");
    const b = add("b", { parentResearchId: "a" });
    const c = add("c", { parentResearchId: "b", running: true });
    const d = add("d", { parentResearchId: "a", loss: 0.5 });
    expect(() => add("e", { parentResearchId: "c" })).toThrow(
      "must finish stopping",
    );
    expect(store.hasResearch("e")).toBe(false);
    expect(new PopulationReader(store, "d").inherited().workers).toEqual([a]);
    expect(store.snapshot("a")).toEqual(before);
    expect(store.workers("c")).toEqual([c]);
    const reader = new PopulationReader(store, "c");
    expect(reader.inherited().workers).toEqual([a, b]);
    expect(reader.snapshot(1).workers).toEqual([a, b]);
    const queries = new Queries(store, "c", reader);
    await expect(queries.get(c.worker_id)).resolves.toMatchObject({
      ancestor_ids: [a.worker_id, b.worker_id],
    });
    await expect(queries.get(d.worker_id)).rejects.toThrow("Unknown worker");
    expect(queries.frontier().items.map((item) => item.worker_id)).toEqual([
      a.worker_id,
    ]);
    const first = queries.list({}, undefined, undefined, 1);
    expect(first.workers.map((worker) => worker.worker_id)).toEqual([
      c.worker_id,
    ]);
    expect(first.total_workers).toBe(3);
    // A new local Worker would appear on page two if the cursor used live rows.
    store.mutate("c", "worker_queued", (m) =>
      store.saveWorker(m, {
        ...workerFixture(m.research, "c-later"),
        created_at: c.created_at - 1,
      }),
    );
    expect(queries.list().total_workers).toBe(4);
    const rest = queries.list({}, undefined, first.next_cursor!, 5);
    expect(rest.total_workers).toBe(3);
    expect(rest.workers.map((worker) => worker.worker_id)).toEqual([
      b.worker_id,
      a.worker_id,
    ]);
    expect(
      queries
        .list({ status: "failed" })
        .workers.map((worker) => worker.worker_id),
    ).toEqual([c.worker_id, b.worker_id]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("replays from cached frames without changing earlier Worker or research records", () => {
  const root = mkdtempSync(join(tmpdir(), "evo-replay-"));
  const store = new Store(join(root, "state.sqlite"));
  try {
    const research = researchFixture(root, "replay");
    const id = research.research_id;
    store.createResearch(research);
    const worker = {
      ...workerFixture(research, "worker"),
      status: "completed" as const,
      result: {
        primary: { loss: 1 },
        auxiliary: { observation: { count: 1 } },
        selected_runs: [1],
      },
    };
    const first = store.mutate(id, "worker_changed", (m) => {
      store.saveWorker(m, worker);
    }).seq;
    const second = store.mutate(id, "worker_changed", (m) => {
      m.research.researcher_refresh_count += 1;
      store.saveWorker(m, {
        ...worker,
        result: { ...worker.result, auxiliary: { observation: { count: 2 } } },
      });
    }).seq;
    const third = store.mutate(id, "worker_changed", (m) => {
      store.saveWorker(m, workerFixture(research, "another"));
    }).seq;
    store.mutate(id, "worker_changed", (m) => {
      store.saveWorker(m, workerFixture(research, "latest"));
    });
    const reader = new PopulationReader(store, id);
    const preserved = reader.localSnapshot(first);
    for (const seq of [second, third, second, 1, third]) {
      expect(reader.localSnapshot(seq)).toEqual(store.snapshot(id, seq));
      expect(preserved).toEqual(store.snapshot(id, first));
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

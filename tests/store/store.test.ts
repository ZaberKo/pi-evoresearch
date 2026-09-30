import { resolve } from "node:path";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  rm,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research, Worker } from "../../src/protocol/index.js";
import { hash } from "../../src/util.js";
const roots: string[] = [];
const stores: Store[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
function research(
  root: string,
  researchId = "abcdefghijkl",
  commit = "a".repeat(40),
): Research {
  const limits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_version: 0,
    status: "running",
    pause_reason: null,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "idle",
    api_address: null,
    instance_id: null,
    process_id: null,
    process_start_identity: null,
    last_error: null,
    limits,
    baseline: baselineFixture(root, commit),
    config: mergeConfig(),
    ...researchFixtureDocuments({
      spec: researchSpecFixture({ loss: "min" }, ["observation"]),
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_branch: "evo-baseline-" + commit.slice(0, 7),
      title: "Fixture",

      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      limits,
    }),
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.baseline.commit,
    status: "queued",
    description: "Explore the assigned research direction",
    assignment: {
      file_path: resolve(
        resolve(join(s.directory, "worktrees", workerId), "evo-" + workerId),
        "assignment.md",
      ),
      content: "# Proposal",
    },
    worktree_path: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    experiment_path: resolve(
      join(s.directory, "worktrees", workerId),
      "evo-" + workerId,
    ),
    created_at: Date.now(),
    finished_at: null,

    final_commit: null,
    candidate_commit: null,
    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
    runner_token: "test",
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

describe("SQLite transactions and history", () => {
  it("persists atomic mutations and replays a completed request exactly once", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const first = db.mutate(
      s.research_id,
      "increment",
      (m) => {
        m.research.worker_launches++;
        return "accepted";
      },
      "same",
    );
    const duplicate = db.mutate(
      s.research_id,
      "increment",
      () => {
        throw new Error("must not run");
      },
      "same",
    );
    expect(duplicate).toEqual({ ...first, duplicate: true });
    expect(() =>
      db.mutate(s.research_id, "another", () => null, "same"),
    ).toThrow("different action");
    const reopened = database(root);
    expect(reopened.getResearch(s.research_id).worker_launches).toBe(1);
    expect(reopened.events(s.research_id, 0)).toHaveLength(2);
  });
  it("stores independent human-readable research documents and structured error history", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config.pi_model_defaults = {
      model: "fixture/start-model",
      thinkingLevel: "high",
    };
    s.config.effective.roles.researcher = {
      model: "fixture/research-model",
      thinkingLevel: "max",
      compaction: { reserveTokens: 32768, keepRecentTokens: 20000 },
    };
    db.createResearch(s);
    const row = db.db
      .prepare("SELECT data FROM researches WHERE id=?")
      .get(s.research_id) as { data: string };
    const saved = JSON.parse(row.data);
    expect(saved.config).toEqual(s.config);
    expect(saved.config.effective).not.toHaveProperty("context");
    expect(saved.config.pi_model_defaults).not.toHaveProperty("thinking");
    expect(db.snapshot(s.research_id).research.config).toEqual(s.config);
    expect(saved.research_instructions).toEqual(s.research_instructions);
    expect(Object.keys(saved.research_instructions).sort()).toEqual([
      "content",
      "file_path",
    ]);
    expect(saved.research_specification).toEqual(s.research_specification);
    expect(Object.keys(saved.research_specification).sort()).toEqual([
      "content",
      "file_path",
    ]);
    expect(saved.baseline).toEqual({
      commit: s.baseline.commit,
      directory: join(root, "evo-baseline-aaaaaaa"),
      result: { primary: { loss: 100 }, auxiliary: {}, selected_runs: [1] },
    });
    for (const removed of [
      "task",
      "accepted_proposals",
      "state_seq",
      "researcher_epoch",
      "researcher_generation",
      "launch_defaults",
      "role_models",
    ])
      expect(saved).not.toHaveProperty(removed);
    expect(Object.keys(saved.config).sort()).toEqual([
      "effective",
      "pi_model_defaults",
      "sources",
    ]);
    const error = {
      source: "researcher" as const,
      operation: "run",
      occurred_at: new Date().toISOString(),
      message: "Model request failed",
    };
    const failure = db.mutate(s.research_id, "researcher_failed", (m) => {
      m.research.last_error = error;
    });
    expect(db.getResearch(s.research_id).last_error).toEqual(error);
    db.mutate(s.research_id, "researcher_retried", (m) => {
      m.research.last_error = null;
    });
    expect(db.snapshot(s.research_id, failure.seq).research.last_error).toEqual(
      error,
    );
    expect(db.getResearch(s.research_id).last_error).toBeNull();
  });
  it("stores the Worker file objects and rejects changes to the accepted assignment", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root),
      w = worker(s);
    db.createResearch(s);
    db.mutate(s.research_id, "worker_created", (m) => db.saveWorker(m, w));
    const row = db.db
      .prepare("SELECT data FROM workers WHERE id=?")
      .get(w.worker_id) as { data: string };
    const saved = JSON.parse(row.data);
    expect(saved.worktree_path).toBe(
      join(s.directory, "worktrees", w.worker_id),
    );
    expect(saved.experiment_path).toBe(
      join(saved.worktree_path, "evo-" + w.worker_id),
    );
    expect(saved.assignment).toEqual({
      file_path: join(saved.experiment_path, "assignment.md"),
      content: "# Proposal",
    });
    expect(saved.result).toBeNull();
    for (const old of [
      "worktree",
      "record_directory",
      "assignment_title",
      "assignment_hash",
      "metrics",
      "selected_runs",
    ])
      expect(saved).not.toHaveProperty(old);
    db.mutate(s.research_id, "same_assignment", (m) =>
      db.saveWorker(m, {
        ...w,
        description: "Explore the assigned research direction",
        assignment: {
          file_path: w.assignment.file_path,
          content: w.assignment.content,
        },
      }),
    );
    for (const key of ["file_path", "content"] as const) {
      expect(() =>
        db.mutate(s.research_id, "changed_assignment", (m) =>
          db.saveWorker(m, {
            ...w,
            description: "Explore the assigned research direction",
            assignment: { ...w.assignment, [key]: "changed" },
          }),
        ),
      ).toThrow("Immutable Worker field: assignment." + key);
    }
    expect(db.worker(s.research_id, w.worker_id).assignment).toEqual(
      w.assignment,
    );
  });
  it("rolls back entity rows and journal together", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    expect(() =>
      db.mutate(s.research_id, "broken", (m) => {
        db.saveWorker(m, worker(s));
        m.research.worker_launches++;
        throw new Error("injected");
      }),
    ).toThrow("injected");
    expect(db.workers(s.research_id)).toEqual([]);
    expect(db.getResearch(s.research_id).worker_launches).toBe(0);
    expect(db.events(s.research_id, 0)).toHaveLength(1);
  });
  it("cannot overwrite another research through a colliding entity ID", async () => {
    const root = await directory(),
      db = database(root),
      a = research(root),
      b = research(root, "bcdefghijklm");
    db.createResearch(a);
    db.createResearch(b);
    db.mutate(a.research_id, "accepted", (m) => db.saveWorker(m, worker(a)));
    expect(() =>
      db.mutate(b.research_id, "collision", (m) => db.saveWorker(m, worker(b))),
    ).toThrow("another research");
    expect(db.worker(a.research_id, "mnopqrstuvwx").research_id).toBe(
      a.research_id,
    );
  });
  it.each([undefined, 1])(
    "keeps snapshot %s in one read transaction while another connection commits",
    async (asOf) => {
      const root = await directory(),
        db = database(root),
        other = database(root),
        s = research(root);
      db.createResearch(s);
      const original = db.getResearch.bind(db);
      let once = true;
      db.getResearch = (id: string) => {
        const value = original(id);
        if (once) {
          once = false;
          other.mutate(s.research_id, "new_worker", (m) =>
            other.saveWorker(m, worker(s)),
          );
        }
        return value;
      };
      const snap = db.snapshot(s.research_id, asOf);
      expect(snap.as_of_seq).toBe(1);
      expect(snap.workers).toEqual([]);
      expect(db.snapshot(s.research_id).workers).toHaveLength(1);
    },
  );
  it("does not include later events in historical results or overwrite session watermarks", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.watermark(s.research_id, "researcher", 1, "/native/session.jsonl", 30);
    expect(() =>
      db.watermark(s.research_id, "researcher", 1, "/native/session.jsonl", 60),
    ).toThrow("immutable");
    db.mutate(s.research_id, "accepted", (m) => db.saveWorker(m, worker(s)));
    const history = db.snapshot(s.research_id, 1);
    expect(history.workers).toEqual([]);
    expect(history.as_of_seq).toBe(1);
    expect(history.llm.active).toBeNull();
    expect(
      db.snapshot(s.research_id, db.getResearch(s.research_id).state_version)
        .llm.active,
    ).toBeNull();
    expect(db.watermarkedSession(s.research_id, "researcher", 1)?.bytes).toBe(
      30,
    );
  });
  it("reads current entities without replay and preserves their order when the sequence becomes historical", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    for (const [id, created_at] of [
      ["z", 2],
      ["a", 1],
      ["b", 1],
    ] as const) {
      db.mutate(s.research_id, "accepted", (m) => {
        db.saveWorker(m, { ...worker(s, id), created_at });
        db.saveMessage(m, {
          message_id: id,
          research_id: s.research_id,
          worker_id: id,
          role: "researcher",
          kind: "test",
          text: id,
          mode: "queue",
          created_at,
          acknowledged_at: null,
        });
      });
    }
    const seq = db.getResearch(s.research_id).state_version;
    const prepare = vi.spyOn(db.db, "prepare");
    const current = db.snapshot(s.research_id, seq);
    expect(
      prepare.mock.calls.some(([sql]) => sql.includes("FROM events")),
    ).toBe(false);
    prepare.mockRestore();
    expect(current.workers.map((w) => w.worker_id)).toEqual(["a", "b", "z"]);
    expect(current.llm.active).toBeNull();
    db.mutate(s.research_id, "later", (m) => {
      m.research.last_error = {
        source: "researcher",
        operation: "run",
        occurred_at: new Date().toISOString(),
        message: "later",
      };
    });
    expect(db.snapshot(s.research_id, seq)).toEqual(current);
  });
  it("does not silently discard a second worker from one event", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    expect(() =>
      db.mutate(s.research_id, "batch", (m) => {
        db.saveWorker(m, worker(s));
        db.saveWorker(m, worker(s, "nopqrstuvwxy"));
      }),
    ).toThrow("one worker");
    expect(db.workers(s.research_id)).toEqual([]);
  });
  it("rejects a mailbox request ID reused with a different recipient or payload", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.enqueue(
      s.research_id,
      "researcher",
      "message",
      { text: "first" },
      "same",
    );
    expect(() =>
      db.enqueue(s.research_id, "worker", "message", { text: "first" }, "same"),
    ).toThrow("different content");
    expect(
      db.enqueue(
        s.research_id,
        "researcher",
        "message",
        { text: "first" },
        "same",
      ),
    ).toBe("same");
  });
});

describe("transaction-bound session watermarks", () => {
  it("binds a native session read boundary to the event being committed", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const result = db.mutate(s.research_id, "session_updated", (m) => {
      db.watermark(
        s.research_id,
        "researcher",
        m.research.state_version + 1,
        "/session.jsonl",
        120,
      );
      return {};
    });
    expect(
      db.watermarkedSession(s.research_id, "researcher", result.seq),
    ).toEqual({ path: "/session.jsonl", bytes: 120 });
    expect(() =>
      db.watermark(
        s.research_id,
        "researcher",
        result.seq + 1,
        "/session.jsonl",
        180,
      ),
    ).toThrow("Invalid session watermark");
    expect(() =>
      db.mutate(s.research_id, "failed_update", (m) => {
        db.watermark(
          s.research_id,
          "researcher",
          m.research.state_version + 1,
          "/session.jsonl",
          180,
        );
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(
      db.watermarkedSession(s.research_id, "researcher", result.seq + 1)?.bytes,
    ).toBe(120);
  });
});

it("uses the current SQLite open state and allows owner cleanup to run twice", async () => {
  const root = await mkdtemp(join(tmpdir(), "evo-store-close-"));
  const store = new Store(join(root, "state.sqlite"));
  try {
    expect(store.closed).toBe(false);
    store.db.close();
    expect(store.closed).toBe(true);
    expect(() => store.close()).not.toThrow();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the initial SQLite schema aligned with the typed Drizzle tables", async () => {
  const { getTableConfig } = await import("drizzle-orm/sqlite-core");
  const schema = await import("../../src/store/schema.js");
  const db = database(await directory());
  for (const table of Object.values(schema)) {
    const config = getTableConfig(table);
    const columns = db.db
      .prepare('SELECT name,type,"notnull",pk FROM pragma_table_info(?)')
      .all(config.name) as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    expect(
      columns.map(({ name, type, notnull }) => ({
        name,
        type: type.toLowerCase(),
        notNull: !!notnull,
      })),
    ).toEqual(
      config.columns.map((column) => ({
        name: column.name,
        type: column.getSQLType(),
        notNull: column.notNull,
      })),
    );
    const expectedKeys = config.primaryKeys.flatMap((key) =>
      key.columns.map((c) => c.name),
    );
    if (!expectedKeys.length)
      expectedKeys.push(
        ...config.columns.filter((c) => c.primary).map((c) => c.name),
      );
    expect(
      columns
        .filter((c) => c.pk)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
    ).toEqual(expectedKeys);
    const indexes = db.db
      .prepare("SELECT name FROM pragma_index_list(?) WHERE origin='c'")
      .all(config.name) as { name: string }[];
    expect(indexes.map((i) => i.name).sort()).toEqual(
      config.indexes.map((i) => i.config.name).sort(),
    );
    for (const idx of config.indexes) {
      const fields = db.db
        .prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
        .all(idx.config.name) as { name: string }[];
      expect(fields.map((f) => f.name)).toEqual(
        idx.config.columns.map((c) => ("name" in c ? c.name : undefined)),
      );
    }
  }
});

it("records the end of every terminal Worker outcome and clears it on resumed work", async () => {
  const db = database(await directory());
  const s = research(db.path);
  db.createResearch(s);
  const w = worker(s);
  db.mutate(s.research_id, "created", (m) => db.saveWorker(m, w));
  for (const status of ["failed", "interrupted"] as const) {
    db.mutate(s.research_id, status, (m) => db.saveWorker(m, { ...w, status }));
    const stopped = db.worker(s.research_id, w.worker_id);
    expect(stopped.finished_at).toEqual(expect.any(Number));
    expect(stopped).not.toHaveProperty("completed_seq");
    db.mutate(s.research_id, "running", (m) =>
      db.saveWorker(m, { ...stopped, status: "running" }),
    );
    expect(db.worker(s.research_id, w.worker_id).finished_at).toBeNull();
  }
});

it("reports an incompatible schema without rewriting or migrating its columns", async () => {
  const root = await directory();
  const db = database(root);
  db.db.exec("ALTER TABLE workers RENAME COLUMN finished_at TO completed_at");
  db.close();
  expect(() => new Store(join(root, "state.sqlite"))).toThrow(
    "Unsupported SQLite schema for table workers",
  );
  const { default: Database } = await import("better-sqlite3");
  const raw = new Database(join(root, "state.sqlite"));
  try {
    expect(
      raw
        .prepare(
          "SELECT name FROM pragma_table_info('workers') WHERE name='completed_at'",
        )
        .get(),
    ).toBeTruthy();
  } finally {
    raw.close();
  }
});

it("keeps complete current rows and writes only net nested changes to events", async () => {
  const root = await directory(),
    db = database(root),
    r = research(root),
    w = worker(r);
  db.createResearch(r);
  db.mutate(r.research_id, "created", (m) => db.saveWorker(m, w));
  const first = db.getResearch(r.research_id).state_version;
  const writes = vi.spyOn(db.db, "prepare");
  const changed = db.mutate(r.research_id, "changed", (m) => {
    const current = db.worker(r.research_id, w.worker_id);
    current.last_error = {
      source: "worker",
      operation: "run",
      occurred_at: "2026-09-19T00:00:00.000Z",
      message: "temporary",
    };
    db.saveWorker(m, current);
    current.last_error.message = "final";
    db.saveWorker(m, current);
    m.research.config.effective.roles.worker.model = "fixture/new-model";
  });
  expect(
    writes.mock.calls.some(([sql]) => /insert into ["`]?workers/i.test(sql)),
  ).toBe(false);
  expect(
    writes.mock.calls.some(([sql]) => /update ["`]?workers/i.test(sql)),
  ).toBe(true);
  writes.mockRestore();
  const event = db.events(r.research_id, first)[0]!;
  expect(JSON.stringify(event)).not.toContain(w.assignment.content);
  expect(event.effects.worker?.changes).toEqual([
    {
      operation: "set",
      path: ["last_error"],
      value: { ...db.worker(r.research_id, w.worker_id).last_error },
    },
  ]);
  expect(event.effects.research?.changes).toContainEqual({
    operation: "set",
    path: ["config", "effective", "roles", "worker", "model"],
    value: "fixture/new-model",
  });
  expect(db.worker(r.research_id, w.worker_id).assignment).toEqual(
    w.assignment,
  );
  db.mutate(r.research_id, "clear", (m) => {
    const current = db.worker(r.research_id, w.worker_id);
    current.last_error = null;
    db.saveWorker(m, current);
  });
  expect(
    db.snapshot(r.research_id, changed.seq).workers[0]!.last_error?.message,
  ).toBe("final");
  expect(db.snapshot(r.research_id, first).workers[0]!.last_error).toBeNull();
  expect(db.worker(r.research_id, w.worker_id).last_error).toBeNull();
});

it("rejects incompatible event data without trying to migrate it", async () => {
  const root = await directory(),
    db = database(root),
    r = research(root);
  db.createResearch(r);
  db.db
    .prepare(
      "UPDATE events SET data=json_remove(data,'$.effects.research.changes')",
    )
    .run();
  const path = db.path;
  db.close();
  expect(() => new Store(path)).toThrow("Unsupported event data format");
});

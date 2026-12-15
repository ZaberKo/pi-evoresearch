import {
  researchFixture,
  workerFixture as worker,
} from "../support/research.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfig } from "../../src/config/index.js";

import type { Research, SessionRef } from "../../src/protocol/index.js";
import { Store } from "../../src/store/index.js";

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
  return researchFixture(root, researchId, commit, mergeConfig());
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
    s.research_specification.file_path = join(root, "research_spec.json");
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
    expect(saved.project_root).toBe(root);
    expect(saved).not.toHaveProperty("directory");
    expect(db.getResearch(s.research_id)).toEqual(s);
    expect(saved.research_instructions).toEqual({
      ...s.research_instructions,
      file_path: "./research.md",
    });
    expect(Object.keys(saved.research_instructions).sort()).toEqual([
      "content",
      "file_path",
    ]);
    expect(saved.research_specification).toEqual({
      ...s.research_specification,
      file_path: "./research_spec.json",
    });
    expect(Object.keys(saved.research_specification).sort()).toEqual([
      "content",
      "file_path",
    ]);
    expect(saved.baseline).toEqual({
      commit: s.baseline.commit,
      directory: "evo-baseline-aaaaaaa",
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
    expect(db.worker(s.research_id, w.worker_id)).toEqual(w);
    expect(saved).not.toHaveProperty("worktree_path");
    expect(saved).not.toHaveProperty("experiment_path");
    expect(saved).not.toHaveProperty("branch");
    expect(saved.assignment).toEqual({ content: "# Proposal" });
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
  it("batches separate events and receipts atomically and rejects escaped or nested writers", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    let escaped!: Store["mutate"];
    expect(() =>
      db.batch((mutate) => {
        escaped = mutate;
        mutate(
          s.research_id,
          "first",
          (m) => db.saveWorker(m, worker(s)),
          "first",
        );
        mutate(
          s.research_id,
          "second",
          (m) => db.saveWorker(m, worker(s, "second")),
          "second",
        );
        throw new Error("rollback the entire batch");
      }),
    ).toThrow("entire batch");
    expect(db.workers(s.research_id)).toEqual([]);
    expect(db.events(s.research_id, 0)).toHaveLength(1);
    expect(db.replay(s.research_id, "first", "first")).toBeUndefined();
    expect(() => escaped(s.research_id, "outside", () => {})).toThrow(
      "batch has ended",
    );
    expect(() =>
      db.batch((mutate) =>
        mutate(s.research_id, "nested", () => {
          mutate(s.research_id, "inside", () => {});
        }),
      ),
    ).toThrow("Nested mutation");
    expect(() =>
      db.batch((mutate) =>
        mutate(s.research_id, "nested", () => {
          db.mutate(s.research_id, "inside", () => {});
        }),
      ),
    ).toThrow("Nested write transaction");
    expect(() =>
      db.batch(async (mutate) => {
        mutate(s.research_id, "async", (m) => db.saveWorker(m, worker(s)));
      }),
    ).toThrow("must be synchronous");
    expect(db.workers(s.research_id)).toEqual([]);
    expect(() =>
      db.batch((mutate) => {
        try {
          mutate(s.research_id, "caught", (m) => {
            db.saveWorker(m, worker(s));
            throw new Error("failed mutation");
          });
        } catch {
          /* Catching the error must not commit unjournaled rows. */
        }
      }),
    ).toThrow("Mutation batch failed");
    expect(db.workers(s.research_id)).toEqual([]);
    const result = db.batch((mutate) => {
      mutate(
        s.research_id,
        "first",
        (m) => db.saveWorker(m, worker(s)),
        "first",
      );
      return mutate(
        s.research_id,
        "second",
        (m) => db.saveWorker(m, worker(s, "second")),
        "second",
      );
    });
    expect(result.seq).toBe(3);
    expect(db.workers(s.research_id)).toHaveLength(2);
    expect(db.events(s.research_id, 0).map((e) => e.type)).toEqual([
      "research_started",
      "first",
      "second",
    ]);
    expect(db.replay(s.research_id, "first", "first")?.seq).toBe(2);
  });

  it("clears live occupancy and admission queues after stop without erasing live owners' leases", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "worker_created", (m) =>
      db.saveWorker(m, worker(s)),
    );
    db.db
      .prepare("INSERT INTO llm_requests VALUES(?,?,?,?,?,?,?)")
      .run(
        "live-helper",
        s.research_id,
        process.pid,
        "identity",
        "helper",
        "active",
        1,
      );
    db.waitingEvaluations = () => ["mnopqrstuvwx"];
    const running = db.getResearch(s.research_id).state_version;
    expect(db.snapshot(s.research_id).llm.active).toBe(1);
    expect(db.runtimeStatus(s.research_id).evaluation_queue).toEqual([
      "mnopqrstuvwx",
    ]);
    db.mutate(s.research_id, "stopped", (m) => {
      m.research.status = "stopped";
    });
    const cleared = {
      llm: {
        active: null,
        queued: null,
        limit: s.config.effective.llm.max_concurrent_requests,
      },
      evaluation_queue: [],
    };
    expect(db.runtimeStatus(s.research_id)).toEqual({
      ...cleared,
      seq: db.getResearch(s.research_id).state_version,
    });
    expect(db.snapshot(s.research_id)).toMatchObject(cleared);
    expect(db.snapshot(s.research_id, running).llm.active).toBeNull();
    expect(db.requestCounts(s.research_id)).toEqual([
      { status: "active", n: 1 },
    ]);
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
  it("does not include later events in historical results", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "accepted", (m) => db.saveWorker(m, worker(s)));
    const history = db.snapshot(s.research_id, 1);
    expect(history.workers).toEqual([]);
    expect(history.as_of_seq).toBe(1);
    expect(history.llm.active).toBeNull();
    expect(
      db.snapshot(s.research_id, db.getResearch(s.research_id).state_version)
        .llm.active,
    ).toBeNull();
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
    const replay = vi.spyOn(db, "eventEffects");
    const current = db.snapshot(s.research_id, seq);
    expect(replay).not.toHaveBeenCalled();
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
    expect(replay).toHaveBeenCalledWith(s.research_id, { through: seq });
    replay.mockRestore();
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
  const row = db.db
    .prepare("SELECT effects FROM events WHERE research_id=? AND seq=?")
    .get(r.research_id, event.seq) as { effects: string };
  expect(JSON.parse(row.effects)).toEqual(event.effects);
  for (const key of ["research_id", "seq", "type", "created_at"])
    expect(JSON.parse(row.effects)).not.toHaveProperty(key);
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
      "UPDATE events SET effects=json_remove(effects,'$.research.changes')",
    )
    .run();
  // Earlier databases have no data-format version, as well as older effects.
  db.db.pragma("user_version=0");
  const before = db.db.prepare("SELECT * FROM events").all();
  expect(() => new Store(db.path)).toThrow("Unsupported SQLite data format");
  expect(db.db.prepare("SELECT * FROM events").all()).toEqual(before);
  expect(db.db.pragma("user_version", { simple: true })).toBe(0);
});

it("does not record no-op mutations but preserves their command receipts", async () => {
  const root = await directory(),
    db = database(root),
    s = research(root),
    w = worker(s);
  db.createResearch(s);
  db.mutate(s.research_id, "worker_created", (m) => db.saveWorker(m, w));
  const seq = db.getResearch(s.research_id).state_version;
  const action = vi.fn((m: import("../../src/store/index.js").Mutation) => {
    db.saveWorker(m, db.worker(s.research_id, w.worker_id));
    return { accepted: true };
  });
  const receipt = db.mutate(
    s.research_id,
    "unchanged",
    action,
    "request",
    "args",
  );
  expect(receipt.seq).toBe(seq);
  expect(db.events(s.research_id, 0).length).toBe(seq);
  db.mutate(s.research_id, "changed", (m) => {
    m.research.researcher_status = "running";
  });
  expect(
    db.mutate(s.research_id, "unchanged", action, "request", "args"),
  ).toEqual({ ...receipt, duplicate: true });
  expect(action).toHaveBeenCalledTimes(1);
  expect(() =>
    db.mutate(s.research_id, "unchanged", action, "request", "different"),
  ).toThrow("different arguments");
});

it("derives historical versions from event sequences without copying version patches", async () => {
  const root = await directory(),
    db = database(root),
    s = research(root),
    w = worker(s);
  db.createResearch(s);
  const created = db.mutate(s.research_id, "worker_created", (m) =>
    db.saveWorker(m, w),
  );
  const expected = db.snapshot(s.research_id, created.seq);
  db.mutate(s.research_id, "worker_running", (m) =>
    db.saveWorker(m, { ...w, status: "running" }),
  );
  const events = db.events(s.research_id, 0);
  expect(JSON.stringify(events)).not.toContain('"state_version"');
  expect(events[1]!.effects.research).toBeUndefined();
  const history = db.snapshot(s.research_id, created.seq);
  expect(history).toEqual(expected);
  history.workers[0]!.assignment.content = "consumer edit";
  history.research.config.effective.llm.max_concurrent_requests = 999;
  expect(db.snapshot(s.research_id, created.seq)).toEqual(expected);
  expect(db.worker(s.research_id, w.worker_id).assignment.content).toBe(
    w.assignment.content,
  );
});

it("keeps the registered session path when a conflicting publication rolls back", async () => {
  const root = await directory();
  const db = database(root);
  const s = research(root);
  db.createResearch(s);
  const ref: SessionRef = {
    file_path: join(root, "researcher.jsonl"),
    session_id: "original-session",
    leaf_id: "first",
    last_entry_id: "first",
    branch_hash: "first-branch",
  };
  db.mutate(s.research_id, "session_updated", (m) => {
    db.registerSessionFile(s.research_id, ref);
    m.research.researcher_session = ref;
  });
  const next = {
    ...ref,
    leaf_id: "second",
    last_entry_id: "second",
    branch_hash: "second-branch",
  };
  const { seq } = db.mutate(s.research_id, "session_updated", (m) => {
    m.research.researcher_session = next;
  });
  expect(() =>
    db.batch((mutate) => {
      mutate(s.research_id, "would_commit", (m) => {
        m.research.worker_launches++;
      });
      mutate(s.research_id, "session_updated", (m) => {
        m.research.researcher_session = {
          ...next,
          file_path: join(root, "other.jsonl"),
        };
      });
    }),
  ).toThrow("A recorded session file identity is immutable");
  expect(db.researchSessionPaths(s.research_id)).toEqual([ref.file_path]);
  expect(db.getResearch(s.research_id)).toMatchObject({
    state_version: seq,
    worker_launches: s.worker_launches,
    researcher_session: next,
  });
  expect(db.researchSessionReferences(s.research_id, seq)).toEqual([next]);
});

it("rejects incomplete event history instead of showing a partially rebuilt snapshot", async () => {
  const root = await directory(),
    db = database(root),
    s = research(root);
  db.createResearch(s);
  db.mutate(s.research_id, "running", (m) => {
    m.research.researcher_status = "running";
  });
  db.mutate(s.research_id, "idle", (m) => {
    m.research.researcher_status = "idle";
  });
  db.mutate(s.research_id, "running", (m) => {
    m.research.researcher_status = "running";
  });
  db.db
    .prepare("DELETE FROM events WHERE research_id=? AND seq=2")
    .run(s.research_id);
  expect(() => db.snapshot(s.research_id, 3)).toThrow(
    "Incomplete research event history",
  );
});

it("resolves session paths across a replacement, including rereads within the write transaction", async () => {
  const root = await directory();
  const db = database(join(root, "evoresearch"));
  const r = research(root);
  const w = worker(r);
  const ref = (name: string) => ({
    session_id: name,
    file_path: join(root, "sessions", name + ".jsonl"),
    leaf_id: null,
    last_entry_id: null,
    branch_hash: name,
  });
  db.createResearch(r);
  const first = db.mutate(r.research_id, "created", (m) => {
    w.session = ref("first");
    db.saveWorker(m, w);
    expect(db.worker(r.research_id, w.worker_id)).toEqual(w);
  });
  const second = db.mutate(r.research_id, "session_updated", (m) => {
    w.session = ref("second");
    db.saveWorker(m, w);
    m.usage_session = ref("diagnostic");
  });
  db.mutate(r.research_id, "later", (m) => m.research.worker_launches++);
  const events = db.db.prepare("SELECT effects FROM events").pluck().all();
  expect(JSON.stringify(events)).not.toContain(".jsonl");
  expect(db.snapshot(r.research_id, first.seq).workers[0]?.session).toEqual(
    ref("first"),
  );
  expect(db.snapshot(r.research_id, second.seq).workers[0]?.session).toEqual(
    ref("second"),
  );
  expect(db.researchSessionReferences(r.research_id, second.seq)).toEqual([
    ref("first"),
    ref("second"),
    ref("diagnostic"),
  ]);
});

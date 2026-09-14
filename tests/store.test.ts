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
import { Store } from "../src/store/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Research, Worker } from "../src/protocol/index.js";
import { hash } from "../src/util.js";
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
    max_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
    max_repairs: null,
  };
  return {
    research_id: researchId,
    directory: join(root, ".evoresearch", researchId),
    created_at: Date.now(),
    state_seq: 0,
    status: "running",
    pause_reason: null,
    accepted_proposals: 0,
    researcher_epoch: 0,
    researcher_session: null,
    researcher_status: "idle",
    address: null,
    instance_id: null,
    owner_pid: null,
    owner_start: null,
    last_error: null,
    limits,
    config: mergeConfig(),
    task: {
      path: join(root, "research.md"),
      raw: "fixture",
      hash: "fixture",
      comparison_hash: "fixed",
      repo: root,
      base_commit: commit,
      title: "Fixture",
      goal: "Minimize loss",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [{ key: "observation", description: "Observation" }],
      scope: {
        allow: ["src/**", "evo-*/**"],
        deny: ["src/protected.ts"],
        description: "Edit only src and own records",
      },
      evaluation: {
        command: "node src/model.js",
        working_directory: ".",
        setup_commands: [],
        description: "fixed",
        pass_environment: [],
        inputs: [],
      },
      limits,
    },
  };
}
function worker(s: Research, workerId = "mnopqrstuvwx"): Worker {
  return {
    worker_id: workerId,
    research_id: s.research_id,
    parent_worker_id: null,
    parent_commit: s.task.base_commit,
    status: "queued",
    assignment: "# Proposal",
    assignment_hash: hash("# Proposal"),
    assignment_title: "Proposal",
    worktree: join(s.directory, "worktrees", workerId),
    branch: "evo-" + workerId,
    record_directory: "evo-" + workerId,
    created_at: Date.now(),
    completed_at: null,

    completed_seq: null,
    final_commit: null,
    candidate_commit: null,
    code_hash: null,
    report_path: null,
    metrics: null,
    session: null,
    source: {
      session: null,
      state_seq: 1,
      assignment_hash: hash("# Proposal"),
      config: s.config.effective,
    },
    repair_count: 0,
    error: null,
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
        m.research.accepted_proposals++;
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
    expect(reopened.getResearch(s.research_id).accepted_proposals).toBe(1);
    expect(reopened.events(s.research_id, 0)).toHaveLength(2);
  });
  it("rolls back entity rows and journal together", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    expect(() =>
      db.mutate(s.research_id, "broken", (m) => {
        db.saveWorker(m, worker(s));
        m.research.accepted_proposals++;
        throw new Error("injected");
      }),
    ).toThrow("injected");
    expect(db.workers(s.research_id)).toEqual([]);
    expect(db.getResearch(s.research_id).accepted_proposals).toBe(0);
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
      db.snapshot(s.research_id, db.getResearch(s.research_id).state_seq).llm
        .active,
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
    const seq = db.getResearch(s.research_id).state_seq;
    const prepare = vi.spyOn(db.db, "prepare");
    const current = db.snapshot(s.research_id, seq);
    expect(
      prepare.mock.calls.some(([sql]) => sql.includes("FROM events")),
    ).toBe(false);
    prepare.mockRestore();
    expect(current.workers.map((w) => w.worker_id)).toEqual(["a", "b", "z"]);
    expect(current.llm.active).toBeNull();
    db.mutate(s.research_id, "later", (m) => {
      m.research.last_error = "later";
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
        m.research.state_seq + 1,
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
          m.research.state_seq + 1,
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

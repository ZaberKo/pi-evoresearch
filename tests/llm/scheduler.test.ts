import { normalizeContext } from "@earendil-works/pi-ai";
import { resolve } from "node:path";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import {
  researchSpecFixture,
  researchSpecDocument,
} from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  createAssistantMessageEventStream,
  fauxProvider,
  fauxAssistantMessage,
  type Provider,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { LLMScheduler } from "../../src/llm/index.js";
import { sleep } from "../../src/util.js";
import { processIdentity } from "../../src/process/identity.js";
import * as processState from "../../src/process/state.js";
import { linuxProcessStat } from "../support/process.js";
import * as fsPromises from "node:fs/promises";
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
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});
const stores: Store[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "evo-review-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.restoreAllMocks();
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
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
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
  };
}
function database(root: string) {
  const store = new Store(join(root, "state.sqlite"));
  stores.push(store);
  return store;
}

async function waitFor(predicate: () => boolean) {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Timed out waiting for condition");
    await sleep(5);
  }
}
function controlled(name = "controlled") {
  const fake = fauxProvider({
    provider: name,
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  const calls: { finish: () => void; signal: AbortSignal | undefined }[] = [];
  const stream = (
    model: Model<Api>,
    context: Parameters<Provider["streamSimple"]>[1],
    options?: Parameters<Provider["streamSimple"]>[2],
  ) => {
    const result = createAssistantMessageEventStream();
    const message = {
      ...fauxAssistantMessage("finished"),
      provider: name,
      model: "test",
    };
    result.push({ type: "start", partial: message });
    calls.push({
      signal: options?.signal,
      finish: () => {
        result.push({ type: "done", reason: "stop", message });
        result.end(message);
      },
    });
    return result;
  };
  return {
    provider: { ...fake.provider, stream, streamSimple: stream } as Provider,
    model: fake.getModel(),
    calls,
  };
}
function count(db: Store, state = "active") {
  return (
    db.db
      .prepare("SELECT COUNT(*) AS n FROM llm_requests WHERE status=?")
      .get(state) as { n: number }
  ).n;
}
describe("real LLM stream leases", () => {
  it("holds a slot through streaming and releases it before the next model request", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "test_limit", (m) => {
      m.research.config.effective.llm.max_concurrent_requests = 1;
    });
    const backend = controlled(),
      gate = new LLMScheduler(db, s.research_id, "worker").providerGate(
        backend.provider,
      );
    const first = gate.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(() => backend.calls.length === 1);
    const second = gate.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(
      () => backend.calls.length === 1 && count(db, "queued") === 1,
    );
    expect(count(db)).toBe(1);
    await sleep(30);
    expect(backend.calls).toHaveLength(1);
    backend.calls[0]!.finish();
    await first.result();
    await waitFor(() => backend.calls.length === 2);
    expect(count(db)).toBe(1);
    backend.calls[1]!.finish();
    await second.result();
    await waitFor(() => count(db) === 0);
  });
  it("cancels queued requests without touching the active stream", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "test_limit", (m) => {
      m.research.config.effective.llm.max_concurrent_requests = 1;
    });
    const scheduler = new LLMScheduler(db, s.research_id, "worker"),
      release = await scheduler.acquire(),
      abort = new AbortController();
    const waiting = scheduler.acquire(abort.signal);
    const rejected = expect(waiting).rejects.toThrow("cancelled");
    await waitFor(() => count(db, "queued") === 1);
    abort.abort();
    await rejected;
    expect(count(db)).toBe(1);
    expect(count(db, "queued")).toBe(0);
    release();
    release();
    expect(count(db)).toBe(0);
  });
  it("allows each research to use its full limit independently", async () => {
    const root = await directory(),
      db = database(root),
      a = research(root),
      b = research(root, "bcdefghijklm");
    db.createResearch(a);
    db.createResearch(b);
    for (const r of [a, b])
      db.mutate(r.research_id, "test_limit", (m) => {
        m.research.config.effective.llm.max_concurrent_requests = 1;
      });
    const as = new LLMScheduler(db, a.research_id, "worker"),
      bs = new LLMScheduler(db, b.research_id, "worker");
    const release = await as.acquire(),
      order: string[] = [];
    const a2 = as.acquire().then((r) => {
      order.push("a");
      return r;
    });
    await waitFor(() => count(db, "queued") === 1);
    const b1 = bs.acquire().then((r) => {
      order.push("b");
      return r;
    });
    await waitFor(() => count(db) === 2);
    expect(count(db, "queued")).toBe(1);
    const releaseB = await b1;
    expect(order).toEqual(["b"]);
    releaseB();
    release();
    const releaseA = await a2;
    releaseA();
  });
  it("round-robins sources within a research while keeping each source FIFO", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "test_limit", (m) => {
      m.research.config.effective.llm.max_concurrent_requests = 1;
    });
    const researcher = new LLMScheduler(db, s.research_id, "researcher"),
      worker = new LLMScheduler(db, s.research_id, "worker");
    const release = await researcher.acquire();
    const order: string[] = [];
    const first = researcher.acquire().then((release) => {
      order.push("researcher-first");
      return release;
    });
    await waitFor(() => count(db, "queued") === 1);
    const second = researcher.acquire().then((release) => {
      order.push("researcher-second");
      return release;
    });
    await waitFor(() => count(db, "queued") === 2);
    const other = worker.acquire().then((release) => {
      order.push("worker");
      return release;
    });
    await waitFor(() => count(db, "queued") === 3);
    release();
    const releaseOther = await other;
    expect(order).toEqual(["worker"]);
    releaseOther();
    const releaseFirst = await first;
    expect(order).toEqual(["worker", "researcher-first"]);
    releaseFirst();
    const releaseSecond = await second;
    expect(order).toEqual(["worker", "researcher-first", "researcher-second"]);
    releaseSecond();
  });
  it("skips a research at its limit without blocking capacity for another research", async () => {
    const root = await directory(),
      db = database(root),
      a = research(root),
      b = research(root, "bcdefghijklm");
    a.config.effective.llm.max_concurrent_requests = 1;
    db.createResearch(a);
    db.createResearch(b);

    const as = new LLMScheduler(db, a.research_id, "worker"),
      bs = new LLMScheduler(db, b.research_id, "worker");
    const releaseA = await as.acquire();
    let acquiredSecondA = false;
    const secondA = as.acquire().then((release) => {
      acquiredSecondA = true;
      return release;
    });
    await waitFor(() => count(db, "queued") === 1);
    const releaseB = await bs.acquire();
    expect(count(db)).toBe(2);
    expect(acquiredSecondA).toBe(false);
    releaseB();
    await sleep(80);
    expect(acquiredSecondA).toBe(false);
    releaseA();
    const releaseSecondA = await secondA;
    releaseSecondA();
    expect(count(db)).toBe(0);
  });
  it.each([1, 40])(
    "reads scheduling data once per research/source with %i queued requests",
    async (queuedCount) => {
      const root = await directory(),
        db = database(root),
        s = research(root);
      db.createResearch(s);
      const ownerStart = (await processIdentity(process.pid))!;
      const insert = db.db.prepare(
        "INSERT INTO llm_requests(id,research_id,owner_pid,owner_start_identity,source,status,created_at) VALUES(?,?,?,?,?,?,?)",
      );
      // Older scheduling history determines fairness; these later requests must
      // remain behind the real acquire call in the same source's FIFO queue.
      db.setMetadata("llm_last_source/" + s.research_id + "/worker", 3);
      for (let index = 0; index < queuedCount; index++)
        insert.run(
          "later-" + index,
          s.research_id,
          process.pid,
          ownerStart,
          "worker",
          "queued",
          Date.now() + 60_000 + index,
        );
      const readResearch = vi.spyOn(db, "getResearch");
      const readSetting = vi.spyOn(db, "metadata");
      const prepare = vi.spyOn(db.db, "prepare");
      const release = await new LLMScheduler(
        db,
        s.research_id,
        "worker",
      ).acquire();
      expect(readResearch.mock.calls).toEqual([[s.research_id]]);
      expect(
        readSetting.mock.calls.filter(([key]) => key.startsWith("llm_last_")),
      ).toEqual([["llm_last_source/" + s.research_id + "/worker"]]);
      expect(
        prepare.mock.calls.filter(([sql]) =>
          /^select .*count\(\*\).*from "llm_requests"/i.test(sql),
        ),
      ).toHaveLength(1);
      release();
      expect(count(db, "queued")).toBe(queuedCount);
    },
  );
  it("does not bypass a different provider called inside another provider stream", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);

    const backend = controlled("inner"),
      scheduler = new LLMScheduler(db, s.research_id, "researcher"),
      inner = scheduler.providerGate(backend.provider);
    const fake = fauxProvider({ provider: "outer", models: [{ id: "test" }] });
    const outer = {
      ...fake.provider,
      streamSimple: () => {
        const result = createAssistantMessageEventStream();
        void (async () => {
          const message = await inner
            .streamSimple(backend.model, normalizeContext({ messages: [] }))
            .result();
          result.push({ type: "done", reason: "stop", message });
          result.end(message);
        })();
        return result;
      },
    } as Provider;
    const running = scheduler
      .providerGate(outer)
      .streamSimple(fake.getModel(), normalizeContext({ messages: [] }));
    await waitFor(() => backend.calls.length === 1);
    expect(count(db)).toBe(2);
    backend.calls[0]!.finish();
    await running.result();
    await waitFor(() => count(db) === 0);
  });
  it("rewraps a provider with the receiving research scheduler instead of charging the original research", async () => {
    const root = await directory(),
      db = database(root),
      a = research(root),
      b = research(root, "bcdefghijklm");
    db.createResearch(a);
    db.createResearch(b);
    const backend = controlled(),
      first = new LLMScheduler(db, a.research_id, "researcher").providerGate(
        backend.provider,
      ),
      second = new LLMScheduler(db, b.research_id, "reviewer").providerGate(
        first,
      );
    const running = second.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(() => backend.calls.length === 1);
    const rows = db.db
      .prepare(
        "SELECT research_id,source FROM llm_requests WHERE status='active'",
      )
      .all();
    expect(rows).toEqual([{ research_id: b.research_id, source: "reviewer" }]);
    backend.calls[0]!.finish();
    await running.result();
    await waitFor(() => count(db) === 0);
  });
  it("keeps occupancy until transport settles after request timeout", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config.effective.llm.request_timeout_seconds = 0.02;
    db.createResearch(s);
    const backend = controlled(),
      gate = new LLMScheduler(db, s.research_id, "worker").providerGate(
        backend.provider,
      );
    const running = gate.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(() => backend.calls[0]?.signal?.aborted === true);
    expect(count(db)).toBe(1);
    backend.calls[0]!.finish();
    const result = await running.result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("timeout");
    await waitFor(() => count(db) === 0);
  });
  it.each([30 * 24 * 3600, Number.MAX_VALUE])(
    "does not prematurely abort a stream with a %s second request timeout",
    async (seconds) => {
      const root = await directory(),
        db = database(root),
        s = research(root);
      s.config.effective.llm.request_timeout_seconds = seconds;
      db.createResearch(s);
      const backend = controlled();
      const running = new LLMScheduler(db, s.research_id, "worker")
        .providerGate(backend.provider)
        .streamSimple(backend.model, normalizeContext({ messages: [] }));
      await waitFor(() => backend.calls.length === 1);
      await sleep(20);
      expect(backend.calls[0]!.signal!.aborted).toBe(false);
      backend.calls[0]!.finish();
      expect((await running.result()).stopReason).toBe("stop");
      expect(count(db)).toBe(0);
    },
  );
  it("releases on synchronous provider failures and returns Pi error events", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const fake = controlled(),
      bad = {
        ...fake.provider,
        streamSimple: () => {
          throw new Error("provider failed");
        },
      } as Provider;
    const result = await new LLMScheduler(db, s.research_id, "worker")
      .providerGate(bad)
      .streamSimple(fake.model, normalizeContext({ messages: [] }))
      .result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("provider failed");
    await waitFor(() => count(db) === 0);
  });
  it("gates native deferred-response polling instead of bypassing API capacity", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    db.mutate(s.research_id, "test_limit", (m) => {
      m.research.config.effective.llm.max_concurrent_requests = 1;
    });
    const backend = controlled();
    const provider = {
      ...backend.provider,
      fetchDeferred: backend.provider.streamSimple,
    } as unknown as Provider;
    const scheduler = new LLMScheduler(db, s.research_id, "worker"),
      release = await scheduler.acquire();
    const running = scheduler.providerGate(provider).fetchDeferred!(
      backend.model,
      { id: "deferred-fixture" } as never,
    );
    await waitFor(() => count(db, "queued") === 1);
    expect(backend.calls).toHaveLength(0);
    release();
    await waitFor(() => backend.calls.length === 1);
    expect(count(db)).toBe(1);
    backend.calls[0]!.finish();
    await running.result();
    await waitFor(() => count(db) === 0);
  });
  it("reconciles confirmed dead owners while preserving the actual live owner", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const insert = db.db.prepare(
      "INSERT INTO llm_requests(id,research_id,owner_pid,owner_start_identity,source,status,created_at) VALUES(?,?,?,?,?,?,?)",
    );
    insert.run(
      "dead",
      s.research_id,
      999999999,
      "old",
      "worker",
      "active",
      Date.now(),
    );
    insert.run(
      "live",
      s.research_id,
      process.pid,
      (await processIdentity(process.pid))!,
      "worker",
      "active",
      Date.now(),
    );
    await new LLMScheduler(db, s.research_id, "worker").reconcile();
    expect(count(db)).toBe(1);
    expect(db.db.prepare("SELECT id FROM llm_requests").all()).toEqual([
      { id: "live" },
    ]);
  });
});

// A zombie retains its PID and creation identity until its parent reaps it.
it.skipIf(process.platform !== "linux")(
  "releases zombie-owned LLM slots even while their PID still exists",
  async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const pid = 2147483646;
    db.db
      .prepare(
        "INSERT INTO llm_requests(id,research_id,owner_pid,owner_start_identity,source,status,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run("zombie", s.research_id, pid, "100", "worker", "active", Date.now());
    const originalRead = fsPromises.readFile;
    vi.spyOn(fsPromises, "readFile").mockImplementation(((path, ...args) =>
      path === `/proc/${pid}/stat`
        ? Promise.resolve(linuxProcessStat(pid, { state: "Z" }))
        : originalRead(path, ...args)) as typeof fsPromises.readFile);
    await new LLMScheduler(db, s.research_id, "supervisor").reconcile();
    expect(count(db)).toBe(0);
  },
);

it("retains request slots when process ownership cannot be established", async () => {
  const root = await directory(),
    db = database(root),
    s = research(root);
  db.createResearch(s);
  db.db
    .prepare(
      "INSERT INTO llm_requests(id,research_id,owner_pid,owner_start_identity,source,status,created_at) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "unknown",
      s.research_id,
      12345,
      "100",
      "worker",
      "active",
      Date.now(),
    );
  vi.spyOn(processState, "inspectProcess").mockResolvedValue("unknown");
  await new LLMScheduler(db, s.research_id, "supervisor").reconcile();
  expect(count(db)).toBe(1);
});

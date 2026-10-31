import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  normalizeContext,
  retryAssistantCall,
  type Api,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import {
  researchFixtureDocuments,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import { LLMScheduler } from "../../src/llm/index.js";
import { processIdentity } from "../../src/process/identity.js";
import * as processState from "../../src/process/state.js";
import type { Research } from "../../src/protocol/index.js";
import { Store } from "../../src/store/index.js";
import { sleep } from "../../src/util.js";
import { baselineFixture } from "../support/baseline.js";
import { linuxProcessStat } from "../support/process.js";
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
    _model: Model<Api>,
    _context: Parameters<Provider["streamSimple"]>[1],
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
  it("admits more than four simultaneous streams with a null limit and still tracks their leases", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config = mergeConfig({ llm: { max_concurrent_requests: null } });
    db.createResearch(s);
    const createdSeq = db.getResearch(s.research_id).state_version;
    const backend = controlled();
    const streams = Array.from({ length: 6 }, (_, i) =>
      new LLMScheduler(db, s.research_id, "worker-" + i)
        .providerGate(backend.provider)
        .streamSimple(backend.model, normalizeContext({ messages: [] })),
    );
    await waitFor(() => backend.calls.length === 6);
    expect(count(db)).toBe(6);
    expect(count(db, "queued")).toBe(0);
    expect(db.snapshot(s.research_id).llm).toEqual({
      active: 6,
      queued: 0,
      limit: null,
    });
    db.mutate(s.research_id, "test_event", () => {});
    expect(db.snapshot(s.research_id, createdSeq).llm).toEqual({
      active: null,
      queued: null,
      limit: null,
    });
    for (const call of backend.calls) call.finish();
    await Promise.all(streams.map((stream) => stream.result()));
    await waitFor(() => count(db) === 0);
    expect(count(db, "queued")).toBe(0);
  });
  it("preserves a quota error returned during timeout cancellation without retrying it", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config.effective.llm.request_timeout_seconds = 0.02;
    db.createResearch(s);
    const backend = controlled();
    const response = fauxAssistantMessage("Provider detail", {
      stopReason: "error",
      errorMessage: "429 insufficient_quota",
    });
    response.usage.input = 100;
    response.usage.output = 20;
    response.usage.totalTokens = 120;
    const produce = vi.fn((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      options.signal.addEventListener(
        "abort",
        () => {
          stream.push({ type: "error", reason: "error", error: response });
          stream.end(response);
        },
        { once: true },
      );
      return stream;
    });
    const gate = new LLMScheduler(db, s.research_id, "researcher").providerGate(
      {
        ...backend.provider,
        streamSimple: produce,
      },
    );
    const result = await retryAssistantCall(
      () =>
        gate
          .streamSimple(backend.model, normalizeContext({ messages: [] }))
          .result(),
      { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      undefined,
    );
    expect(produce).toHaveBeenCalledOnce();
    expect(result.errorMessage).toContain("insufficient_quota");
    expect(result.errorMessage).toContain("timeout");
    expect(result.content).toEqual(response.content);
    expect(result.usage).toEqual(response.usage);
    expect(count(db)).toBe(0);
  });

  it("retains an observed terminal response if provider teardown subsequently throws", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const backend = controlled();
    const response = fauxAssistantMessage("Provider detail", {
      stopReason: "error",
      errorMessage: "insufficient_quota",
    });
    response.usage.input = 100;
    const source = createAssistantMessageEventStream();
    const provider: Provider = {
      ...backend.provider,
      streamSimple: () =>
        new Proxy(source, {
          get(target, key) {
            if (key === Symbol.asyncIterator)
              return async function* () {
                yield { type: "error", reason: "error", error: response };
                throw new Error("Transport reader failed");
              };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    };
    const result = await new LLMScheduler(db, s.research_id, "worker")
      .providerGate(provider)
      .streamSimple(backend.model, normalizeContext({ messages: [] }))
      .result();
    expect(result.content).toEqual(response.content);
    expect(result.usage).toEqual(response.usage);
    expect(result.errorMessage).toContain("insufficient_quota");
    expect(result.errorMessage).toContain("Transport reader failed");
    expect(count(db)).toBe(0);
  });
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
    const cancellation = new Error("Caller cancelled queued request");
    const waiting = scheduler.acquire(abort.signal);
    const rejected = expect(waiting).rejects.toBe(cancellation);
    await waitFor(() => count(db, "queued") === 1);
    abort.abort(cancellation);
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
    "keeps state reads constant and reads fairness once per source with %i queued requests",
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
      expect(readResearch.mock.calls).toEqual([
        [s.research_id],
        [s.research_id],
      ]);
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
  it.each(["request timeout", "caller cancellation", "owner shutdown"])(
    "reports an unresponsive transport after %s without pretending it settled",
    async (cause) => {
      const root = await directory(),
        db = database(root),
        s = research(root);
      if (cause === "request timeout")
        s.config.effective.llm.request_timeout_seconds = 0.02;
      db.createResearch(s);
      const backend = controlled();
      const caller = new AbortController();
      const owner = new AbortController();
      const notify = vi.fn();
      const scheduler = new LLMScheduler(
        db,
        s.research_id,
        "worker",
        owner.signal,
        { cancellationGraceMs: 10, onUnresponsiveCancellation: notify },
      );
      const running = scheduler
        .providerGate(backend.provider)
        .streamSimple(backend.model, normalizeContext({ messages: [] }), {
          signal: caller.signal,
        });
      let settled = false;
      const response = running.result().finally(() => {
        settled = true;
      });
      await waitFor(() => backend.calls.length === 1);
      if (cause === "caller cancellation")
        caller.abort(new Error("Caller cancelled"));
      if (cause === "owner shutdown")
        owner.abort(new Error("Owner is closing"));
      await waitFor(() => notify.mock.calls.length === 1);
      expect(notify.mock.calls[0]![0]).toBeInstanceOf(Error);
      expect(notify.mock.calls[0]![0].message).toContain(
        "provider did not finish after cancellation",
      );
      expect(backend.calls[0]!.signal!.aborted).toBe(true);
      expect(settled).toBe(false);
      expect(count(db)).toBe(1);
      await sleep(20);
      expect(notify).toHaveBeenCalledOnce();

      backend.calls[0]!.finish();
      const result = await response;
      expect(result.stopReason).toBe(
        cause === "request timeout" ? "error" : "aborted",
      );
      expect(count(db)).toBe(0);
    },
  );
  it("allows a promptly cancelled transport to settle and retry without escalation", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config.effective.llm.request_timeout_seconds = 0.02;
    db.createResearch(s);
    const backend = controlled();
    const notify = vi.fn();
    const scheduler = new LLMScheduler(
      db,
      s.research_id,
      "researcher",
      undefined,
      { cancellationGraceMs: 30, onUnresponsiveCancellation: notify },
    );
    const gate = scheduler.providerGate(backend.provider);
    const running = gate.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(() => backend.calls.length === 1);
    backend.calls[0]!.signal!.addEventListener(
      "abort",
      () => backend.calls[0]!.finish(),
      { once: true },
    );
    expect((await running.result()).stopReason).toBe("error");
    expect(count(db)).toBe(0);
    // Native Pi can issue its next attempt because no role failure was reported.
    const retry = gate.streamSimple(
      backend.model,
      normalizeContext({ messages: [] }),
    );
    await waitFor(() => backend.calls.length === 2);
    backend.calls[1]!.finish();
    expect((await retry.result()).stopReason).toBe("stop");
    await sleep(50);
    expect(notify).not.toHaveBeenCalled();
    expect(count(db)).toBe(0);
  });
  it("does not escalate cancellation of a queued request that never started a transport", async () => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config.effective.llm.max_concurrent_requests = 1;
    db.createResearch(s);
    const backend = controlled();
    const notify = vi.fn();
    const scheduler = new LLMScheduler(db, s.research_id, "worker", undefined, {
      cancellationGraceMs: 10,
      onUnresponsiveCancellation: notify,
    });
    const release = await scheduler.acquire();
    const controller = new AbortController();
    const running = scheduler
      .providerGate(backend.provider)
      .streamSimple(backend.model, normalizeContext({ messages: [] }), {
        signal: controller.signal,
      });
    await waitFor(() => count(db, "queued") === 1);
    controller.abort();
    expect((await running.result()).stopReason).toBe("aborted");
    await sleep(20);
    expect(notify).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(0);
    expect(count(db, "queued")).toBe(0);
    expect(count(db)).toBe(1);
    release();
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
    const originalRead = (
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      )
    ).readFile;
    const readFile = vi.mocked(fsPromises.readFile);
    readFile.mockImplementation(((
      path: Parameters<typeof fsPromises.readFile>[0],
      ...args: [options?: Parameters<typeof fsPromises.readFile>[1]]
    ) =>
      path === `/proc/${pid}/stat`
        ? Promise.resolve(linuxProcessStat(pid, { state: "Z" }))
        : originalRead(path, args[0] ?? null)) as typeof fsPromises.readFile);
    try {
      await new LLMScheduler(db, s.research_id, "supervisor").reconcile();
      expect(count(db)).toBe(0);
    } finally {
      readFile.mockImplementation(originalRead);
    }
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

it.each(["global", "owner"])(
  "rechecks %s pause atomically when granting a request slot",
  async (kind) => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    db.createResearch(s);
    const backend = controlled();
    let checks = 0,
      ownerAllowed = true;
    const scheduler = new LLMScheduler(db, s.research_id, "worker", undefined, {
      waitBeforeRequest: async () => {
        if (++checks === 1)
          queueMicrotask(() => {
            if (kind === "owner") ownerAllowed = false;
            else
              db.mutate(s.research_id, "pause", (m) => {
                m.research.status = "paused";
                m.research.pause_reason = "user";
              });
          });
      },
      canRequest: () => ownerAllowed,
    });
    const response = scheduler
      .providerGate(backend.provider)
      .streamSimple(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => checks >= 1);
    await sleep(60);
    expect(backend.calls).toHaveLength(0);
    expect(count(db)).toBe(0);
    ownerAllowed = true;
    db.mutate(s.research_id, "resume", (m) => {
      m.research.status = "running";
      m.research.pause_reason = null;
    });
    await waitFor(() => backend.calls.length === 1);
    backend.calls[0]!.finish();
    await response.result();
    expect(count(db)).toBe(0);
  },
);

it.each(["resume", "cancel"])(
  "removes a suspended owner's queue position while healthy requests continue (%s)",
  async (action) => {
    const root = await directory(),
      db = database(root),
      s = research(root);
    s.config = mergeConfig({ llm: { max_concurrent_requests: 1 } });
    db.createResearch(s);
    const suspendedOwner = new AbortController();
    const healthyOwner = new AbortController();
    let suspended = false;
    const waitingScheduler = new LLMScheduler(
      db,
      s.research_id,
      "suspended-worker",
      suspendedOwner.signal,
      {
        canRequest: () => !suspended,
        waitBeforeRequest: async (signal) => {
          while (suspended) {
            signal?.throwIfAborted();
            await sleep(5);
          }
          signal?.throwIfAborted();
        },
      },
    );
    let releaseHolder: (() => void) | undefined = await new LLMScheduler(
      db,
      s.research_id,
      "holder",
    ).acquire();
    let releaseWaiting: (() => void) | undefined;
    let releaseHealthy: (() => void) | undefined;
    let waitingError: unknown;
    const waiting = waitingScheduler.acquire().then(
      (release) => {
        releaseWaiting = release;
      },
      (error: unknown) => {
        waitingError = error;
      },
    );
    let healthy: Promise<void> | undefined;
    try {
      await waitFor(() => count(db, "queued") === 1);
      suspended = true;
      await waitFor(() => count(db, "queued") === 0);
      healthy = new LLMScheduler(
        db,
        s.research_id,
        "healthy-worker",
        healthyOwner.signal,
      )
        .acquire()
        .then((release) => {
          releaseHealthy = release;
        });
      await waitFor(() => count(db, "queued") === 1);
      releaseHolder();
      releaseHolder = undefined;
      await waitFor(() => releaseHealthy !== undefined);
      expect(db.getResearch(s.research_id).status).toBe("running");
      expect(releaseWaiting).toBeUndefined();
      releaseHealthy!();
      releaseHealthy = undefined;
      if (action === "resume") {
        suspended = false;
        await waitFor(() => releaseWaiting !== undefined);
        expect(waitingError).toBeUndefined();
        releaseWaiting!();
        releaseWaiting = undefined;
      } else {
        const reason = new Error("Suspended owner stopped");
        suspendedOwner.abort(reason);
        await waiting;
        expect(waitingError).toBe(reason);
      }
      expect(count(db)).toBe(0);
      expect(count(db, "queued")).toBe(0);
    } finally {
      suspendedOwner.abort();
      healthyOwner.abort();
      releaseHolder?.();
      releaseWaiting?.();
      releaseHealthy?.();
      await Promise.allSettled([waiting, healthy]);
    }
  },
);

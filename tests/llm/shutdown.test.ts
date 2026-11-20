import { normalizeContext, retryAssistantCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  type Provider,
} from "@earendil-works/pi-ai";
import { LLMScheduler } from "../../src/llm/index.js";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research } from "../../src/protocol/index.js";

const fixtures: { root: string; store: Store }[] = [];
afterEach(() => {
  for (const { root, store } of fixtures.splice(0)) {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Scheduler fixture did not become ready");
    await delay(5);
  }
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "evo-llm-shutdown-"));
  const store = new Store(join(root, "state.sqlite"));
  fixtures.push({ root, store });
  const researchId = "scheduler-shutdown";
  // Scheduler tests require only identity and concurrency config, no experiment.
  store.createResearch({
    research_id: researchId,
    state_version: 0,
    config: mergeConfig({ llm: { max_concurrent_requests: 1 } }),
  } as unknown as Research);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  let finish: ((error?: string) => void) | undefined;
  const calls: {
    finish: (error?: string) => void;
    signal: AbortSignal | undefined;
  }[] = [];
  const backend = {
    ...fake.provider,
    streamSimple(_model, _context, options) {
      const source = createAssistantMessageEventStream();
      const message = fauxAssistantMessage("finished");
      message.usage = {
        input: 100,
        output: 20,
        cacheRead: 10,
        cacheWrite: 0,
        totalTokens: 130,
        cost: {
          input: 1,
          output: 2,
          cacheRead: 0.1,
          cacheWrite: 0,
          total: 3.1,
        },
      };
      source.push({ type: "start", partial: message });
      finish = (error) => {
        if (error) {
          message.stopReason = "error";
          message.errorMessage = error;
          source.push({ type: "error", reason: "error", error: message });
        } else source.push({ type: "done", reason: "stop", message });
        source.end(message);
      };
      calls.push({ finish, signal: options?.signal });
      // Deliberately ignore AbortSignal: simulate a misbehaving provider finishing late.
      return source;
    },
  } as Provider;
  return {
    store,
    researchId,
    fake,
    backend,
    calls,
    get finish() {
      return finish;
    },
  };
}

it.each(["owner", "caller"] as const)(
  "late provider completion after %s cancellation and store close cannot reject out of band",
  async (kind) => {
    const f = fixture();
    const stop = new AbortController();
    const caller = new AbortController();
    const onInfrastructureFailure = vi.fn();
    const scheduler = new LLMScheduler(
      f.store,
      f.researchId,
      "worker",
      stop.signal,
      { onInfrastructureFailure },
    );
    const stream = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend))(
      f.fake.getModel(),
      normalizeContext({ messages: [] }),
      {
        signal: caller.signal,
      },
    );
    await until(() => !!f.finish);
    const reason = kind === "owner" ? "Owner closed" : "Caller cancelled";
    (kind === "owner" ? stop : caller).abort(new Error(reason));
    f.store.close();
    f.finish!();
    const response = await stream.result();
    expect(response.stopReason).toBe("aborted");
    expect(response.errorMessage).toContain(reason);
    expect(response.usage.totalTokens).toBe(130);
    expect(response.usage.cost.total).toBe(3.1);
    expect(response.content).toEqual([
      expect.objectContaining({ text: "finished" }),
    ]);
    await delay(25); // Vitest also fails on an unhandled cleanup rejection.
    expect(onInfrastructureFailure).not.toHaveBeenCalled();
  },
);

it("an unexpected store close while a provider is active reports infrastructure failure and preserves its response", async () => {
  const f = fixture();
  const onInfrastructureFailure = vi.fn();
  const scheduler = new LLMScheduler(
    f.store,
    f.researchId,
    "worker",
    undefined,
    { onInfrastructureFailure },
  );
  const gate = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend));
  const stream = gate(f.fake.getModel(), normalizeContext({ messages: [] }));
  const events: string[] = [];
  const collecting = (async () => {
    for await (const event of stream) events.push(event.type);
  })();
  await until(() => !!f.finish);
  f.store.close();
  f.finish!();
  const response = await stream.result();
  await collecting;
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toContain("store closed before slot release");
  expect(response.usage.totalTokens).toBe(130);
  expect(response.usage.cost.total).toBe(3.1);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  expect(events).toContain("error");
  expect(events).not.toContain("done");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(onInfrastructureFailure.mock.calls[0]![0].message).toContain(
    "store closed before slot release",
  );
  await expect(scheduler.acquire()).rejects.toThrow(
    "store closed before slot release",
  );
  expect(
    (await gate(f.fake.getModel(), normalizeContext({ messages: [] })).result())
      .stopReason,
  ).toBe("aborted");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(1);

  const persisted = new Store(f.store.path);
  try {
    expect(
      persisted.db.prepare("SELECT status FROM llm_requests").all(),
    ).toEqual([{ status: "active" }]);
  } finally {
    persisted.close();
  }
});

it("queued requests cancelled after database closure settle without writing through a closed handle", async () => {
  const f = fixture();
  const stop = new AbortController();
  const scheduler = new LLMScheduler(
    f.store,
    f.researchId,
    "worker",
    stop.signal,
  );
  const release = await scheduler.acquire();
  const waiting = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend))(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  );
  await until(
    () =>
      Number(
        (
          f.store.db
            .prepare(
              "SELECT COUNT(*) n FROM llm_requests WHERE status='queued'",
            )
            .get() as { n: number }
        ).n,
      ) === 1,
  );
  stop.abort();
  f.store.close();
  expect(() => release()).not.toThrow();
  expect((await waiting.result()).stopReason).toBe("aborted");
  expect(f.finish).toBeUndefined();
});

it("a live SQLite slot-release failure aborts before any success event", async () => {
  const f = fixture();
  const stream = new LLMScheduler(f.store, f.researchId, "worker").wrapStream(
    f.backend.streamSimple.bind(f.backend),
  )(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  f.store.db.exec(
    "CREATE TRIGGER reject_release BEFORE DELETE ON llm_requests BEGIN SELECT RAISE(ABORT, 'release write refused'); END",
  );
  const events: string[] = [];
  const collecting = (async () => {
    for await (const event of stream) events.push(event.type);
  })();
  f.finish!();
  const response = await stream.result();
  await collecting;
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toContain(
    "Failed to release LLM concurrency slot",
  );
  expect(response.errorMessage).toContain("release write refused");
  expect(response.usage.totalTokens).toBe(130);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  expect(events).toContain("error");
  expect(events).not.toContain("done");
  // A failed delete leaves the lease occupied until owner cleanup succeeds.
  expect(
    f.store.db.prepare("SELECT status FROM llm_requests").get(),
  ).toMatchObject({
    status: "active",
  });
});

it("a request-registration SQL failure notifies once and refuses later work after SQLite recovers", async () => {
  const f = fixture();
  const onInfrastructureFailure = vi.fn();
  const scheduler = new LLMScheduler(
    f.store,
    f.researchId,
    "worker",
    undefined,
    { onInfrastructureFailure },
  );
  const gate = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend));
  f.store.db.exec(
    "CREATE TRIGGER reject_request BEFORE INSERT ON llm_requests BEGIN SELECT RAISE(ABORT, 'request write refused'); END",
  );
  const response = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toContain("request write refused");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(onInfrastructureFailure.mock.calls[0]![0]).toBeInstanceOf(Error);
  expect(onInfrastructureFailure.mock.calls[0]![0].message).toContain(
    "request write refused",
  );
  f.store.db.exec("DROP TRIGGER reject_request");
  await expect(scheduler.acquire()).rejects.toThrow("request write refused");
  const refused = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(refused.stopReason).toBe("aborted");
  expect(refused.errorMessage).toContain("request write refused");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(0);
  expect(f.store.db.prepare("SELECT * FROM llm_requests").all()).toEqual([]);
});

it("stops Pi retries and queued work on release failure while preserving the provider error and billed response", async () => {
  const f = fixture();
  const onInfrastructureFailure = vi.fn();
  const scheduler = new LLMScheduler(
    f.store,
    f.researchId,
    "worker",
    undefined,
    { onInfrastructureFailure },
  );
  const gate = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend));
  const produce = vi.fn(() =>
    gate(f.fake.getModel(), normalizeContext({ messages: [] })).result(),
  );
  let settled = false;
  const retrying = retryAssistantCall(
    produce,
    { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    undefined,
  ).then((response) => {
    settled = true;
    return response;
  });
  await until(() => !!f.finish);
  const waiting = gate(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(
    () =>
      (
        f.store.db
          .prepare("SELECT COUNT(*) n FROM llm_requests WHERE status='queued'")
          .get() as { n: number }
      ).n === 1,
  );
  f.store.db.exec(
    "CREATE TRIGGER reject_release BEFORE DELETE ON llm_requests WHEN OLD.status='active' BEGIN SELECT RAISE(ABORT, 'release write refused'); END",
  );
  f.finish!("Provider rejected the request: HTTP 503");
  await until(() => settled);
  const response = await retrying;
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toBe(
    "Provider rejected the request: HTTP 503\nFailed to release LLM concurrency slot: release write refused",
  );
  expect(response.usage.totalTokens).toBe(130);
  expect(response.usage.cost.total).toBe(3.1);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  const cancelled = await waiting.result();
  expect(cancelled.stopReason).toBe("aborted");
  expect(cancelled.errorMessage).toContain("release write refused");
  expect(produce).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(1);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(onInfrastructureFailure.mock.calls[0]![0].message).toContain(
    "release write refused",
  );
  expect(f.store.db.prepare("SELECT status FROM llm_requests").all()).toEqual([
    { status: "active" },
  ]);

  // A recovered database cannot admit new work for this unhealthy scheduler.
  f.store.db.exec("DROP TRIGGER reject_release");
  await expect(scheduler.acquire()).rejects.toThrow("release write refused");
  const refused = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(refused.stopReason).toBe("aborted");
  expect(refused.errorMessage).toContain("release write refused");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(1);
  expect(f.store.db.prepare("SELECT status FROM llm_requests").all()).toEqual([
    { status: "active" },
  ]);
});

it("a release failure cancels parallel transports without releasing their leases before settlement", async () => {
  const f = fixture();
  f.store.mutate(f.researchId, "parallel", (m) => {
    m.research.config.effective.llm.max_concurrent_requests = 2;
  });
  const onInfrastructureFailure = vi.fn();
  const gate = new LLMScheduler(f.store, f.researchId, "worker", undefined, {
    onInfrastructureFailure,
  }).wrapStream(f.backend.streamSimple.bind(f.backend));
  const first = gate(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => f.calls.length === 1);
  const second = gate(f.fake.getModel(), normalizeContext({ messages: [] }));
  let secondSettled = false;
  const pending = second.result().then((response) => {
    secondSettled = true;
    return response;
  });
  await until(() => f.calls.length === 2);
  f.store.db.exec(
    "CREATE TRIGGER reject_release BEFORE DELETE ON llm_requests WHEN OLD.status='active' BEGIN SELECT RAISE(ABORT, 'release write refused'); END",
  );
  f.calls[0]!.finish();
  expect((await first.result()).stopReason).toBe("aborted");
  expect(f.calls[1]!.signal?.aborted).toBe(true);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  await delay(25);
  expect(secondSettled).toBe(false);
  expect(f.store.db.prepare("SELECT status FROM llm_requests").all()).toEqual([
    { status: "active" },
    { status: "active" },
  ]);

  f.calls[1]!.finish();
  const cancelled = await pending;
  expect(cancelled.stopReason).toBe("aborted");
  expect(cancelled.errorMessage).toContain("release write refused");
  expect(cancelled.usage.totalTokens).toBe(130);
  expect(cancelled.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.store.db.prepare("SELECT status FROM llm_requests").all()).toEqual([
    { status: "active" },
    { status: "active" },
  ]);
});

it.each(["provider", "transport", "owner", "caller"] as const)(
  "does not notify infrastructure failure for a normal %s error or cancellation",
  async (kind) => {
    const f = fixture();
    const owner = new AbortController();
    const caller = new AbortController();
    const onInfrastructureFailure = vi.fn();
    const scheduler = new LLMScheduler(
      f.store,
      f.researchId,
      "worker",
      owner.signal,
      { onInfrastructureFailure },
    );
    const backend =
      kind === "transport"
        ? {
            ...f.backend,
            streamSimple() {
              throw new Error("Provider transport connection failed");
            },
          }
        : f.backend;
    const stream = scheduler.wrapStream(backend.streamSimple.bind(backend))(
      f.fake.getModel(),
      normalizeContext({ messages: [] }),
      {
        signal: caller.signal,
      },
    );
    if (kind !== "transport") {
      await until(() => !!f.finish);
      if (kind === "owner") owner.abort(new Error("Owner closed"));
      if (kind === "caller") caller.abort(new Error("Caller cancelled"));
      f.finish!(
        kind === "provider" ? "Provider rejected: HTTP 503" : undefined,
      );
    }
    const response = await stream.result();
    expect(response.stopReason).toBe(
      kind === "owner" || kind === "caller" ? "aborted" : "error",
    );
    expect(onInfrastructureFailure).not.toHaveBeenCalled();
    expect(f.store.db.prepare("SELECT * FROM llm_requests").all()).toEqual([]);
    if (kind === "provider" || kind === "transport") {
      const release = await scheduler.acquire();
      release();
      expect(onInfrastructureFailure).not.toHaveBeenCalled();
    }
  },
);

it("preserves provider usage when a timeout settles with a billed response", async () => {
  const f = fixture();
  f.store.mutate(f.researchId, "timeout", (m) => {
    m.research.config.effective.llm.request_timeout_seconds = 0.01;
  });
  const stream = new LLMScheduler(f.store, f.researchId, "worker").wrapStream(
    f.backend.streamSimple.bind(f.backend),
  )(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  await delay(30);
  f.finish!();
  const response = await stream.result();
  expect(response.stopReason).toBe("error");
  expect(response.errorMessage).toContain("timeout");
  expect(response.usage.totalTokens).toBe(130);
});

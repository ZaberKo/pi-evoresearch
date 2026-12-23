import { LLMCoordinator } from "../../src/llm/coordinator.js";
import { LLMQueue } from "../../src/llm/queue.js";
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
import { describe, expect, it, vi } from "vitest";
import { LLMRequestHandler } from "../../src/llm/request.js";
import { sleep } from "../../src/util.js";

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
describe("real LLM stream leases", () => {
  it("admits more than four simultaneous streams with a null limit and still tracks their leases", async () => {
    const queue = new LLMQueue(null);

    const backend = controlled();
    const streams = Array.from({ length: 6 }, () =>
      new LLMRequestHandler(queue.openSource(), 30000).wrapStream(
        backend.provider.streamSimple.bind(backend.provider),
      )(backend.model, normalizeContext({ messages: [] })),
    );
    await waitFor(() => backend.calls.length === 6);
    expect(queue.counts().active).toBe(6);
    expect(queue.counts().queued).toBe(0);
    for (const call of backend.calls) call.finish();
    await Promise.all(streams.map((stream) => stream.result()));
    await waitFor(() => queue.counts().active === 0);
    expect(queue.counts().queued).toBe(0);
  });
  it("preserves a quota error returned during timeout cancellation without retrying it", async () => {
    const queue = new LLMQueue(1);
    const timeoutMs = 20;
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
    const gate = new LLMRequestHandler(
      queue.openSource(),
      timeoutMs,
    ).wrapStream(produce);
    const result = await retryAssistantCall(
      () => gate(backend.model, normalizeContext({ messages: [] })).result(),
      { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      undefined,
    );
    expect(produce).toHaveBeenCalledOnce();
    expect(result.errorMessage).toContain("insufficient_quota");
    expect(result.errorMessage).toContain("timeout");
    expect(result.content).toEqual(response.content);
    expect(result.usage).toEqual(response.usage);
    expect(queue.counts().active).toBe(0);
  });

  it("retains an observed terminal response if provider teardown subsequently throws", async () => {
    const queue = new LLMQueue(1);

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
    const result = await new LLMRequestHandler(queue.openSource(), 30000)
      .wrapStream(provider.streamSimple.bind(provider))(
        backend.model,
        normalizeContext({ messages: [] }),
      )
      .result();
    expect(result.content).toEqual(response.content);
    expect(result.usage).toEqual(response.usage);
    expect(result.errorMessage).toContain("insufficient_quota");
    expect(result.errorMessage).toContain("Transport reader failed");
    expect(queue.counts().active).toBe(0);
  });
  it("holds a slot through streaming and releases it before the next model request", async () => {
    const queue = new LLMQueue(1);

    const backend = controlled(),
      gate = new LLMRequestHandler(queue.openSource(), 30000).wrapStream(
        backend.provider.streamSimple.bind(backend.provider),
      );
    const first = gate(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => backend.calls.length === 1);
    const second = gate(backend.model, normalizeContext({ messages: [] }));
    await waitFor(
      () => backend.calls.length === 1 && queue.counts().queued === 1,
    );
    expect(queue.counts().active).toBe(1);
    await sleep(30);
    expect(backend.calls).toHaveLength(1);
    backend.calls[0]!.finish();
    await first.result();
    await waitFor(() => backend.calls.length === 2);
    expect(queue.counts().active).toBe(1);
    backend.calls[1]!.finish();
    await second.result();
    await waitFor(() => queue.counts().active === 0);
  });
  it("cancels queued requests without touching the active stream", async () => {
    const queue = new LLMQueue(1);

    const scheduler = new LLMRequestHandler(queue.openSource(), 30000),
      release = await scheduler.acquire(),
      abort = new AbortController();
    const cancellation = new Error("Caller cancelled queued request");
    const waiting = scheduler.acquire(abort.signal);
    const rejected = expect(waiting).rejects.toBe(cancellation);
    await waitFor(() => queue.counts().queued === 1);
    abort.abort(cancellation);
    await rejected;
    expect(queue.counts().active).toBe(1);
    expect(queue.counts().queued).toBe(0);
    release();
    release();
    expect(queue.counts().active).toBe(0);
  });
  it("gives separate Supervisors independent capacity even with identical request IDs", async () => {
    const a = new LLMQueue(1),
      b = new LLMQueue(1);
    const first = a.openSource(),
      second = b.openSource();
    await first.acquire("one");
    const waiting = first.acquire("two");
    await second.acquire("one");
    expect(a.counts()).toEqual({ active: 1, queued: 1 });
    expect(b.counts()).toEqual({ active: 1, queued: 0 });
    second.release("one");
    expect(a.counts()).toEqual({ active: 1, queued: 1 });
    first.release("one");
    expect(await waiting).toBe(true);
    first.release("two");
  });
  it("prioritizes roles, rotates peers and serves newer helpers first with one slot", async () => {
    const coordinator = new LLMCoordinator(1);
    const bind = (role: "researcher" | "worker" | "reviewer") =>
      coordinator.bindRole(
        role,
        new AbortController().signal,
        () => true,
        async () => {
          throw new Error("Unexpected business request");
        },
      );
    const research = bind("researcher");
    const a = bind("worker");
    const b = bind("worker");
    const review = bind("reviewer");
    await research.submit("active", "llm_acquire", {});
    const order: string[] = [];
    const submit = async (source: typeof a, id: string, subagentOrder = 0) => {
      expect(await source.submit(id, "llm_acquire", { subagentOrder })).toBe(
        true,
      );
      order.push(id);
      await source.submit(id, "llm_release", {});
    };
    const requests = [
      submit(research, "research-helper", 10),
      submit(a, "a"),
      submit(a, "a-new", 2),
      submit(a, "a-old", 1),
      submit(b, "b"),
      submit(review, "review"),
      submit(review, "review-helper", 1),
      submit(a, "a-new-summary", 2),
    ];
    expect(coordinator.counts()).toEqual({
      active: 1,
      queued: requests.length,
    });
    await research.submit("active", "llm_release", {});
    await Promise.all(requests);
    expect(order).toEqual([
      "review-helper",
      "review",
      "a-new",
      "b",
      "a-new-summary",
      "a-old",
      "a",
      "research-helper",
    ]);
    expect(coordinator.counts()).toEqual({ active: 0, queued: 0 });
  });

  it("round-robins sources within a research while keeping each source FIFO", async () => {
    const queue = new LLMQueue(1);

    const firstWorker = new LLMRequestHandler(
        queue.openSource("worker"),
        30000,
      ),
      secondWorker = new LLMRequestHandler(queue.openSource("worker"), 30000);
    const release = await firstWorker.acquire();
    const order: string[] = [];
    const first = firstWorker.acquire().then((release) => {
      order.push("firstWorker-first");
      return release;
    });
    await waitFor(() => queue.counts().queued === 1);
    const second = firstWorker.acquire().then((release) => {
      order.push("firstWorker-second");
      return release;
    });
    await waitFor(() => queue.counts().queued === 2);
    const other = secondWorker.acquire().then((release) => {
      order.push("secondWorker");
      return release;
    });
    await waitFor(() => queue.counts().queued === 3);
    release();
    const releaseOther = await other;
    expect(order).toEqual(["secondWorker"]);
    releaseOther();
    const releaseFirst = await first;
    expect(order).toEqual(["secondWorker", "firstWorker-first"]);
    releaseFirst();
    const releaseSecond = await second;
    expect(order).toEqual([
      "secondWorker",
      "firstWorker-first",
      "firstWorker-second",
    ]);
    releaseSecond();
  });
  it("keeps occupancy until transport settles after request timeout", async () => {
    const queue = new LLMQueue(1);
    const timeoutMs = 20;
    const backend = controlled(),
      gate = new LLMRequestHandler(queue.openSource(), timeoutMs).wrapStream(
        backend.provider.streamSimple.bind(backend.provider),
      );
    const running = gate(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => backend.calls[0]?.signal?.aborted === true);
    expect(queue.counts().active).toBe(1);
    backend.calls[0]!.finish();
    const result = await running.result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("timeout");
    await waitFor(() => queue.counts().active === 0);
  });
  it.each(["request timeout", "caller cancellation", "owner shutdown"])(
    "reports an unresponsive transport after %s without pretending it settled",
    async (cause) => {
      const queue = new LLMQueue(1);
      const timeoutMs = cause === "request timeout" ? 20 : 30000;
      const backend = controlled();
      const caller = new AbortController();
      const owner = new AbortController();
      const notify = vi.fn();
      const scheduler = new LLMRequestHandler(
        queue.openSource(),
        timeoutMs,
        owner.signal,
        { cancellationGraceMs: 10, onUnresponsiveCancellation: notify },
      );
      const running = scheduler.wrapStream(
        backend.provider.streamSimple.bind(backend.provider),
      )(backend.model, normalizeContext({ messages: [] }), {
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
      expect(queue.counts().active).toBe(1);
      await sleep(20);
      expect(notify).toHaveBeenCalledOnce();

      backend.calls[0]!.finish();
      const result = await response;
      expect(result.stopReason).toBe(
        cause === "request timeout" ? "error" : "aborted",
      );
      expect(queue.counts().active).toBe(0);
    },
  );
  it("allows a promptly cancelled transport to settle and retry without escalation", async () => {
    const queue = new LLMQueue(1);
    const timeoutMs = 20;
    const backend = controlled();
    const notify = vi.fn();
    const scheduler = new LLMRequestHandler(
      queue.openSource(),
      timeoutMs,
      undefined,
      { cancellationGraceMs: 30, onUnresponsiveCancellation: notify },
    );
    const gate = scheduler.wrapStream(
      backend.provider.streamSimple.bind(backend.provider),
    );
    const running = gate(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => backend.calls.length === 1);
    backend.calls[0]!.signal!.addEventListener(
      "abort",
      () => backend.calls[0]!.finish(),
      { once: true },
    );
    expect((await running.result()).stopReason).toBe("error");
    expect(queue.counts().active).toBe(0);
    // Native Pi can issue its next attempt because no role failure was reported.
    const retry = gate(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => backend.calls.length === 2);
    backend.calls[1]!.finish();
    expect((await retry.result()).stopReason).toBe("stop");
    await sleep(50);
    expect(notify).not.toHaveBeenCalled();
    expect(queue.counts().active).toBe(0);
  });
  it("does not escalate cancellation of a queued request that never started a transport", async () => {
    const queue = new LLMQueue(1);

    const backend = controlled();
    const notify = vi.fn();
    const scheduler = new LLMRequestHandler(
      queue.openSource(),
      30000,
      undefined,
      {
        cancellationGraceMs: 10,
        onUnresponsiveCancellation: notify,
      },
    );
    const release = await scheduler.acquire();
    const controller = new AbortController();
    const running = scheduler.wrapStream(
      backend.provider.streamSimple.bind(backend.provider),
    )(backend.model, normalizeContext({ messages: [] }), {
      signal: controller.signal,
    });
    await waitFor(() => queue.counts().queued === 1);
    controller.abort();
    expect((await running.result()).stopReason).toBe("aborted");
    await sleep(20);
    expect(notify).not.toHaveBeenCalled();
    expect(backend.calls).toHaveLength(0);
    expect(queue.counts().queued).toBe(0);
    expect(queue.counts().active).toBe(1);
    release();
  });
  it.each([30 * 24 * 3600, Number.MAX_VALUE])(
    "does not prematurely abort a stream with a %s second request timeout",
    async (seconds) => {
      const queue = new LLMQueue(1);
      const timeoutMs = seconds * 1000;
      const backend = controlled();
      const running = new LLMRequestHandler(
        queue.openSource(),
        timeoutMs,
      ).wrapStream(backend.provider.streamSimple.bind(backend.provider))(
        backend.model,
        normalizeContext({ messages: [] }),
      );
      await waitFor(() => backend.calls.length === 1);
      await sleep(20);
      expect(backend.calls[0]!.signal!.aborted).toBe(false);
      backend.calls[0]!.finish();
      expect((await running.result()).stopReason).toBe("stop");
      expect(queue.counts().active).toBe(0);
    },
  );
  it("releases on synchronous provider failures and returns Pi error events", async () => {
    const queue = new LLMQueue(1);

    const fake = controlled(),
      bad = {
        ...fake.provider,
        streamSimple: () => {
          throw new Error("provider failed");
        },
      } as Provider;
    const result = await new LLMRequestHandler(queue.openSource(), 30000)
      .wrapStream(bad.streamSimple.bind(bad))(
        fake.model,
        normalizeContext({ messages: [] }),
      )
      .result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("provider failed");
    await waitFor(() => queue.counts().active === 0);
  });
});

it.each(["global", "owner"])(
  "rechecks %s pause atomically when granting a request slot",
  async (kind) => {
    const queue = new LLMQueue(1);

    const backend = controlled();
    let paused = false;
    const slots = queue.openSource();
    const scheduler = new LLMRequestHandler(slots, 30000, undefined, {
      waitBeforeRequest: async () => {
        while (paused) await sleep(5);
      },
      canRequest: () => !paused,
    });
    // Pause after the grant but before the awaiting Agent receives it.
    const grant = slots.acquire;
    vi.spyOn(slots, "acquire").mockImplementationOnce(async (id) => {
      const granted = await grant(id);
      paused = true;
      if (kind === "global") queue.suspend();
      else slots.suspend();
      return granted;
    });
    const response = scheduler.wrapStream(
      backend.provider.streamSimple.bind(backend.provider),
    )(backend.model, normalizeContext({ messages: [] }));
    await waitFor(() => paused);
    await sleep(60);
    expect(backend.calls).toHaveLength(0);
    expect(queue.counts().active).toBe(0);
    paused = false;
    await waitFor(() => backend.calls.length === 1);
    backend.calls[0]!.finish();
    await response.result();
    expect(queue.counts().active).toBe(0);
  },
);

it.each(["resume", "cancel"])(
  "removes a suspended owner's queue position while healthy requests continue (%s)",
  async (action) => {
    const queue = new LLMQueue(1);

    const suspendedOwner = new AbortController();
    const healthyOwner = new AbortController();
    let suspended = false;
    const suspendedSlots = queue.openSource();
    const waitingScheduler = new LLMRequestHandler(
      suspendedSlots,
      30000,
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
    let releaseHolder: (() => void) | undefined = await new LLMRequestHandler(
      queue.openSource(),
      30000,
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
      await waitFor(() => queue.counts().queued === 1);
      suspended = true;
      suspendedSlots.suspend();
      await waitFor(() => queue.counts().queued === 0);
      healthy = new LLMRequestHandler(
        queue.openSource(),
        30000,
        healthyOwner.signal,
      )
        .acquire()
        .then((release) => {
          releaseHealthy = release;
        });
      await waitFor(() => queue.counts().queued === 1);
      releaseHolder();
      releaseHolder = undefined;
      await waitFor(() => releaseHealthy !== undefined);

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
      expect(queue.counts().active).toBe(0);
      expect(queue.counts().queued).toBe(0);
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

it("removes queued and active requests on exit without affecting other launches", async () => {
  const queue = new LLMQueue(2);
  const gone = queue.openSource(),
    survivor = queue.openSource();
  await gone.acquire("same");
  await survivor.acquire("same");
  const stale = gone.acquire("waiting");
  const next = survivor.acquire("waiting");
  gone.close();
  expect(await stale).toBe(false);
  expect(await next).toBe(true);
  gone.close();
  gone.release("same");
  await expect(gone.acquire("late")).rejects.toThrow("exited");
  expect(queue.counts()).toEqual({ active: 2, queued: 0 });
  survivor.close();
  expect(queue.counts()).toEqual({ active: 0, queued: 0 });
});

it("returns a slot when cancellation overtakes a delayed grant reply", async () => {
  const queue = new LLMQueue(1),
    source = queue.openSource();
  const controller = new AbortController();
  let reply!: () => void;
  const delayed = new Promise<void>((resolve) => {
    reply = resolve;
  });
  const scheduler = new LLMRequestHandler(
    {
      async acquire(id) {
        const granted = await source.acquire(id);
        await delayed;
        return granted;
      },
      release: source.release,
    },
    30000,
  );
  const cancelled = expect(
    scheduler.acquire(controller.signal),
  ).rejects.toThrow("cancelled");
  await waitFor(() => queue.counts().active === 1);
  controller.abort(new Error("cancelled"));
  await cancelled;
  expect(queue.counts()).toEqual({ active: 0, queued: 0 });
  reply();
});

it("defers all queued sources on pause but retains active transports", async () => {
  const queue = new LLMQueue(1),
    first = queue.openSource(),
    second = queue.openSource();
  await first.acquire("active");
  const pending = [first.acquire("one"), second.acquire("two")];
  queue.suspend();
  expect(await Promise.all(pending)).toEqual([false, false]);
  expect(queue.counts()).toEqual({ active: 1, queued: 0 });
  first.release("active");
  expect(await second.acquire("again")).toBe(true);
  second.release("again");
});

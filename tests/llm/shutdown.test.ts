import { normalizeContext, retryAssistantCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { LLMQueue } from "../../src/llm/queue.js";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  type Provider,
} from "@earendil-works/pi-ai";
import { LLMRequestHandler } from "../../src/llm/request.js";
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Scheduler fixture did not become ready");
    await delay(5);
  }
}
function fixture(limit = 1) {
  const queue = new LLMQueue(limit);
  const slots = queue.openSource();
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
    slots,
    queue,
    fake,
    backend,
    calls,
    get finish() {
      return finish;
    },
  };
}

it.each(["owner", "caller"] as const)(
  "late provider completion after %s cancellation cannot reject out of band",
  async (kind) => {
    const f = fixture();
    const stop = new AbortController();
    const caller = new AbortController();
    const onInfrastructureFailure = vi.fn();
    const scheduler = new LLMRequestHandler(f.slots, 30000, stop.signal, {
      onInfrastructureFailure,
    });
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

it("queued requests cancelled during shutdown settle without starting a transport", async () => {
  const f = fixture();
  const stop = new AbortController();
  const scheduler = new LLMRequestHandler(f.slots, 30000, stop.signal);
  const release = await scheduler.acquire();
  const waiting = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend))(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  );
  await until(() => f.queue.counts().queued === 1);
  stop.abort();

  await release();
  expect((await waiting.result()).stopReason).toBe("aborted");
  expect(f.finish).toBeUndefined();
});

it("a slot-release RPC failure aborts before any success event", async () => {
  const f = fixture();
  const stream = new LLMRequestHandler(f.slots, 30000).wrapStream(
    f.backend.streamSimple.bind(f.backend),
  )(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  vi.spyOn(f.slots, "release").mockImplementationOnce(() => {
    throw new Error("release RPC failed");
  });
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
  expect(response.errorMessage).toContain("release RPC failed");
  expect(response.usage.totalTokens).toBe(130);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  expect(events).toContain("error");
  expect(events).not.toContain("done");
  // A failed RPC leaves the lease occupied until owner cleanup succeeds.
  expect(f.queue.counts()).toEqual({ active: 1, queued: 0 });
});

it("an admission RPC failure notifies once and refuses later work after the channel recovers", async () => {
  const f = fixture();
  const onInfrastructureFailure = vi.fn();
  const scheduler = new LLMRequestHandler(f.slots, 30000, undefined, {
    onInfrastructureFailure,
  });
  const gate = scheduler.wrapStream(f.backend.streamSimple.bind(f.backend));
  vi.spyOn(f.slots, "acquire").mockRejectedValueOnce(
    new Error("admission RPC failed"),
  );
  const response = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toContain("admission RPC failed");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(onInfrastructureFailure.mock.calls[0]![0]).toBeInstanceOf(Error);
  expect(onInfrastructureFailure.mock.calls[0]![0].message).toContain(
    "admission RPC failed",
  );

  await expect(scheduler.acquire()).rejects.toThrow("admission RPC failed");
  const refused = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(refused.stopReason).toBe("aborted");
  expect(refused.errorMessage).toContain("admission RPC failed");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(0);
  expect(f.queue.counts()).toEqual({ active: 0, queued: 0 });
});

it("stops Pi retries and queued work on release failure while preserving the provider error and billed response", async () => {
  const f = fixture();
  const onInfrastructureFailure = vi.fn();
  const scheduler = new LLMRequestHandler(f.slots, 30000, undefined, {
    onInfrastructureFailure,
  });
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
  await until(() => f.queue.counts().queued === 1);
  vi.spyOn(f.slots, "release").mockImplementationOnce(() => {
    throw new Error("release RPC failed");
  });
  f.finish!("Provider rejected the request: HTTP 503");
  await until(() => settled);
  const response = await retrying;
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toBe(
    "Provider rejected the request: HTTP 503\nFailed to release LLM concurrency slot: release RPC failed",
  );
  expect(response.usage.totalTokens).toBe(130);
  expect(response.usage.cost.total).toBe(3.1);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  const cancelled = await waiting.result();
  expect(cancelled.stopReason).toBe("aborted");
  expect(cancelled.errorMessage).toContain("release RPC failed");
  expect(produce).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(1);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(onInfrastructureFailure.mock.calls[0]![0].message).toContain(
    "release RPC failed",
  );
  expect(f.queue.counts()).toEqual({ active: 1, queued: 0 });

  // A recovered channel cannot admit new work for this unhealthy scheduler.

  await expect(scheduler.acquire()).rejects.toThrow("release RPC failed");
  const refused = await gate(
    f.fake.getModel(),
    normalizeContext({ messages: [] }),
  ).result();
  expect(refused.stopReason).toBe("aborted");
  expect(refused.errorMessage).toContain("release RPC failed");
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(1);
  expect(f.queue.counts()).toEqual({ active: 1, queued: 0 });
});

it("a release failure cancels parallel transports without releasing their leases before settlement", async () => {
  const f = fixture(2);
  const onInfrastructureFailure = vi.fn();
  const gate = new LLMRequestHandler(f.slots, 30000, undefined, {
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
  vi.spyOn(f.slots, "release").mockImplementation(() => {
    throw new Error("release RPC failed");
  });
  f.calls[0]!.finish();
  expect((await first.result()).stopReason).toBe("aborted");
  expect(f.calls[1]!.signal?.aborted).toBe(true);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  await delay(25);
  expect(secondSettled).toBe(false);
  expect(f.queue.counts()).toEqual({ active: 2, queued: 0 });

  f.calls[1]!.finish();
  const cancelled = await pending;
  expect(cancelled.stopReason).toBe("aborted");
  expect(cancelled.errorMessage).toContain("release RPC failed");
  expect(cancelled.usage.totalTokens).toBe(130);
  expect(cancelled.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  expect(onInfrastructureFailure).toHaveBeenCalledOnce();
  expect(f.queue.counts()).toEqual({ active: 2, queued: 0 });
});

it.each(["provider", "transport", "owner", "caller"] as const)(
  "does not notify infrastructure failure for a normal %s error or cancellation",
  async (kind) => {
    const f = fixture();
    const owner = new AbortController();
    const caller = new AbortController();
    const onInfrastructureFailure = vi.fn();
    const scheduler = new LLMRequestHandler(f.slots, 30000, owner.signal, {
      onInfrastructureFailure,
    });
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
    expect(f.queue.counts()).toEqual({ active: 0, queued: 0 });
    if (kind === "provider" || kind === "transport") {
      const release = await scheduler.acquire();
      release();
      expect(onInfrastructureFailure).not.toHaveBeenCalled();
    }
  },
);

it("preserves provider usage when a timeout settles with a billed response", async () => {
  const f = fixture();
  const stream = new LLMRequestHandler(f.slots, 10).wrapStream(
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

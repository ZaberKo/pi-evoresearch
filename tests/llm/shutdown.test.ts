import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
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
  } as Research);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  let finish: ((error?: string) => void) | undefined;
  const source = createAssistantMessageEventStream();
  const backend = {
    ...fake.provider,
    streamSimple() {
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
      // Deliberately ignore AbortSignal: simulate a misbehaving provider finishing late.
      return source;
    },
  } as Provider;
  return {
    store,
    researchId,
    fake,
    backend,
    get finish() {
      return finish;
    },
  };
}

it("late provider completion after owner cancellation and store close cannot reject out of band", async () => {
  const f = fixture();
  const stop = new AbortController();
  const scheduler = new LLMScheduler(
    f.store,
    f.researchId,
    "worker",
    stop.signal,
  );
  const stream = scheduler
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  stop.abort(new Error("Owner closed"));
  f.store.close();
  f.finish!();
  const response = await stream.result();
  expect(response.stopReason).toBe("aborted");
  expect(response.errorMessage).toContain("Owner closed");
  expect(response.usage.totalTokens).toBe(130);
  expect(response.usage.cost.total).toBe(3.1);
  expect(response.content).toEqual([
    expect.objectContaining({ text: "finished" }),
  ]);
  await delay(25); // Vitest also fails on an unhandled cleanup rejection.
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
  const waiting = scheduler
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }));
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

it("a live SQLite slot-release failure becomes a role error before any success event", async () => {
  const f = fixture();
  const stream = new LLMScheduler(f.store, f.researchId, "worker")
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }));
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
  expect(response.stopReason).toBe("error");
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

it("a live request-registration SQL failure is reported by the model stream", async () => {
  const f = fixture();
  f.store.db.exec(
    "CREATE TRIGGER reject_request BEFORE INSERT ON llm_requests BEGIN SELECT RAISE(ABORT, 'request write refused'); END",
  );
  const response = await new LLMScheduler(f.store, f.researchId, "worker")
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }))
    .result();
  expect(response.stopReason).toBe("error");
  expect(response.errorMessage).toContain("request write refused");
  expect(f.finish).toBeUndefined();
});

it("preserves a provider error when releasing its slot also fails", async () => {
  const f = fixture();
  const stream = new LLMScheduler(f.store, f.researchId, "worker")
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  f.store.db.exec(
    "CREATE TRIGGER reject_release BEFORE DELETE ON llm_requests BEGIN SELECT RAISE(ABORT, 'release write refused'); END",
  );
  f.finish!("Provider rejected the request: HTTP 503");
  const response = await stream.result();
  expect(response.stopReason).toBe("error");
  expect(response.errorMessage).toBe(
    "Provider rejected the request: HTTP 503\nFailed to release LLM concurrency slot: release write refused",
  );
  expect(response.usage.totalTokens).toBe(130);
});

it("preserves provider usage when a timeout settles with a billed response", async () => {
  const f = fixture();
  f.store.mutate(f.researchId, "timeout", (m) => {
    m.research.config.effective.llm.request_timeout_seconds = 0.01;
  });
  const stream = new LLMScheduler(f.store, f.researchId, "worker")
    .providerGate(f.backend)
    .streamSimple(f.fake.getModel(), normalizeContext({ messages: [] }));
  await until(() => !!f.finish);
  await delay(30);
  f.finish!();
  const response = await stream.result();
  expect(response.stopReason).toBe("error");
  expect(response.errorMessage).toContain("timeout");
  expect(response.usage.totalTokens).toBe(130);
});

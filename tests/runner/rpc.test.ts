import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/store/index.js";
import { request, requestControl } from "../../src/runner/rpc.js";
import { errorCode } from "../../src/util.js";

const roots: string[] = [],
  stores: Store[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evo-rpc-"));
  roots.push(root);
  const path = join(root, "state.sqlite");
  const store = new Store(path);
  stores.push(store);
  return { store, path };
}
afterEach(async () => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("bounds a stalled control wait without losing or replaying the original request", async () => {
  const { store } = await fixture();
  vi.useFakeTimers();
  const pending = requestControl(
    store,
    "research",
    "supervisor",
    "failed",
    { error: "Provider quota exhausted" },
    "failure-report",
    undefined,
    150,
  );
  const assertion = expect(pending).rejects.toMatchObject({
    code: "request_timeout",
    request_id: "failure-report",
  });
  await vi.advanceTimersByTimeAsync(150);
  await assertion;
  expect(store.pending("research", "supervisor")).toEqual([
    {
      id: "failure-report",
      method: "failed",
      args: JSON.stringify({ error: "Provider quota exhausted" }),
    },
  ]);

  // Late confirmation is authoritative. Querying with the same ID observes it
  // and Store.enqueue does not add another mutation to the mailbox.
  store.finish("failure-report", { recorded: true });
  await expect(
    requestControl(
      store,
      "research",
      "supervisor",
      "failed",
      { error: "Provider quota exhausted" },
      "failure-report",
      undefined,
      150,
    ),
  ).resolves.toEqual({ recorded: true });
  expect(store.pending("research", "supervisor")).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("preserves owner cancellation and never submits a pre-cancelled control request", async () => {
  const { store } = await fixture();
  vi.useFakeTimers();
  const controller = new AbortController();
  const pending = requestControl(
    store,
    "research",
    "supervisor",
    "register",
    {},
    "register",
    controller.signal,
    1_000,
  );
  const assertion = expect(pending).rejects.toMatchObject({
    code: "request_cancelled",
  });
  controller.abort();
  await vi.advanceTimersByTimeAsync(75);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);

  await expect(
    requestControl(
      store,
      "research",
      "supervisor",
      "register",
      {},
      "pre-cancelled",
      controller.signal,
    ),
  ).rejects.toMatchObject({ code: "request_cancelled" });
  expect(store.response("pre-cancelled")).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps long experiment and review waits governed by their owner signal", async () => {
  const { store } = await fixture();
  vi.useFakeTimers();
  let settled = false;
  const pending = Promise.all(
    ["begin_evaluation", "request_review"].map((method) =>
      request(store, "research", "supervisor", method, {}, method),
    ),
  ).finally(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(settled).toBe(false);
  expect(store.pending("research", "supervisor")).toHaveLength(2);
  store.finish("begin_evaluation", { admitted: true });
  store.finish("request_review", { decision: "approved" });
  await vi.advanceTimersByTimeAsync(75);
  await expect(pending).resolves.toEqual([
    { admitted: true },
    { decision: "approved" },
  ]);
});

it("returns control dispatch failures unchanged and clears the deadline", async () => {
  const { store } = await fixture();
  vi.useFakeTimers();
  const pending = requestControl(
    store,
    "research",
    "supervisor",
    "session",
    {},
    "session-save",
  );
  const assertion = expect(pending).rejects.toMatchObject({
    message: "Recorded session position is invalid",
    code: "invalid_request",
  });
  store.finish(
    "session-save",
    null,
    "Recorded session position is invalid",
    "invalid_request",
  );
  await vi.advanceTimersByTimeAsync(75);
  await assertion;
  expect(vi.getTimerCount()).toBe(0);
});

it("persists RPC error codes independently of human messages across reopen", async () => {
  const { store, path } = await fixture();
  store.enqueue("research", "supervisor", "begin_evaluation", {}, "request");
  store.finish("request", null, "所有执行位置均被占用", "capacity_full");
  store.close();
  const reopened = new Store(path);
  stores.push(reopened);
  await expect(
    request(
      reopened,
      "research",
      "supervisor",
      "begin_evaluation",
      {},
      "request",
    ),
  ).rejects.toMatchObject({
    message: "所有执行位置均被占用",
    code: "capacity_full",
  });
});
it.each(["Capacity is not a valid parameter", ""])(
  "does not infer an error code from message %j",
  async (message) => {
    const { store } = await fixture();
    const result = request(
      store,
      "research",
      "supervisor",
      "operation",
      {},
      "request",
    );
    store.finish("request", null, message);
    await expect(result).rejects.toMatchObject({
      message,
      code: "internal_error",
    });
  },
);
it("preserves explicit non-retry codes even when their messages mention capacity", async () => {
  const { store } = await fixture();
  const result = request(
    store,
    "research",
    "supervisor",
    "operation",
    {},
    "request",
  );
  store.finish(
    "request",
    null,
    "Capacity configuration is invalid",
    "invalid_request",
  );
  store.finish("request", {}, undefined);
  await expect(result).rejects.toMatchObject({ code: "invalid_request" });
  expect(store.response("request")?.error_code).toBe("invalid_request");
});
it("returns successful payloads and explicit cancellation codes", async () => {
  const { store } = await fixture();
  const result = request(
    store,
    "research",
    "supervisor",
    "operation",
    {},
    "request",
  );
  store.finish("request", { accepted: true });
  await expect(result).resolves.toEqual({ accepted: true });
  expect(store.response("request")?.error_code).toBeNull();
  const controller = new AbortController();
  controller.abort();
  await expect(
    request(
      store,
      "research",
      "supervisor",
      "operation",
      {},
      "cancelled",
      controller.signal,
    ),
  ).rejects.toMatchObject({ code: "request_cancelled" });
  expect(store.response("cancelled")).toBeUndefined();
  expect(errorCode(new Error("capacity_full"))).toBe("internal_error");
  expect(errorCode({ code: "capacity_full" })).toBe("capacity_full");
});
it("forwards a Supervisor dispatch error code through its mailbox pump", async () => {
  const { Supervisor } = await import("../../src/supervisor/main.js");
  const { store } = await fixture();
  const supervisor = new Supervisor(store, "research");
  Object.defineProperty(supervisor, "dispatch", {
    value: async () => {
      throw Object.assign(new Error("没有可用名额"), { code: "capacity_full" });
    },
  });
  const result = request(
    store,
    "research",
    "supervisor",
    "begin_evaluation",
    {},
    "request",
  );
  (supervisor as unknown as { operations: { pump(): void } }).operations.pump();
  await expect(result).rejects.toMatchObject({
    message: "没有可用名额",
    code: "capacity_full",
  });
  expect(store.response("request")?.error_code).toBe("capacity_full");
});

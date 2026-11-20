import { afterEach, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { SessionInput } from "../../src/pi/session-input.js";

afterEach(() => vi.useRealTimers());

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  vi.useFakeTimers();
  const native = {
    isCompacting: false,
    isIdle: true,
    agent: { hasQueuedMessages: () => false },
    prompt: vi.fn<AgentSession["prompt"]>(async (_text, options) => {
      options?.preflightResult?.("started");
    }),
    sendCustomMessage: vi.fn<AgentSession["sendCustomMessage"]>(async () => {}),
    compact: vi.fn<AgentSession["compact"]>(),
    waitForIdle: vi.fn<AgentSession["waitForIdle"]>(async () => {}),
    abortCompaction: vi.fn(),
    abortBranchSummary: vi.fn(),
    abortBash: vi.fn(),
    abort: vi.fn<AgentSession["abort"]>(async () => {}),
  };
  // Native abort owns summary cancellation; the wrapper only adds bash shutdown.
  native.abort.mockImplementation(async () => {
    native.abortCompaction();
    native.abortBranchSummary();
  });
  const activity = { ready: vi.fn((idle: boolean) => idle) };
  const input = new SessionInput(
    native as unknown as AgentSession,
    activity,
    (callback) => callback(),
  );
  return { native, activity, input };
}

it("waits for input preparation but admits steering while the model turn is still running", async () => {
  const { native, input } = fixture();
  const prepared = deferred(),
    finished = deferred();
  native.prompt.mockImplementationOnce(async (_text, options) => {
    await prepared.promise;
    options?.preflightResult?.("started");
    await finished.promise;
  });
  const first = input.promptWhenReady("First request");
  const steer = input.promptWhenReady("New evidence", {
    streamingBehavior: "steer",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(native.prompt).toHaveBeenCalledTimes(1);
  prepared.resolve();
  await steer;
  expect(native.prompt).toHaveBeenCalledTimes(2);
  expect(native.prompt.mock.calls[1]?.[1]?.streamingBehavior).toBe("steer");
  finished.resolve();
  await first;
});

it("gives pending input and its settlement priority over an idle wake", async () => {
  const { native, input } = fixture();
  const prepared = deferred();
  const finished = deferred();
  native.prompt.mockImplementationOnce(async (_text, options) => {
    await prepared.promise;
    options?.preflightResult?.("started");
    await finished.promise;
  });
  const messages = [{ customType: "test", content: "Result", display: true }];
  const prompt = input.promptWhenReady("User request");
  const wake = input.sendNotificationBatch(messages);
  await vi.advanceTimersByTimeAsync(0);
  expect(native.sendCustomMessage).not.toHaveBeenCalled();
  prepared.resolve();
  await wake;
  expect(native.sendCustomMessage).not.toHaveBeenCalled();
  finished.resolve();
  await prompt;
  await input.sendNotificationBatch(messages);
  expect(native.sendCustomMessage).toHaveBeenCalledOnce();
});

it("starts a fresh admission chain after cancelling a lone blocked input hook", async () => {
  const { native, input } = fixture();
  const oldHook = deferred(),
    freshHook = deferred();
  for (const hook of [oldHook, freshHook])
    native.prompt.mockImplementationOnce(async (_text, options) => {
      await hook.promise;
      options?.preflightResult?.("started");
    });
  const old = input.promptWhenReady("Old");
  const rejected = expect(old).rejects.toThrow("aborted");
  await vi.advanceTimersByTimeAsync(0);
  await input.abort();
  const fresh = input.promptWhenReady("Fresh");
  const later = input.promptWhenReady("After fresh");
  await vi.advanceTimersByTimeAsync(0);
  expect(native.prompt.mock.calls.map(([text]) => text)).toEqual([
    "Old",
    "Fresh",
  ]);

  oldHook.resolve();
  await rejected;
  await vi.advanceTimersByTimeAsync(0);
  expect(native.prompt).toHaveBeenCalledTimes(2);
  freshHook.resolve();
  await Promise.all([fresh, later]);
  expect(native.prompt.mock.calls.map(([text]) => text)).toEqual([
    "Old",
    "Fresh",
    "After fresh",
  ]);
});

it("does not let a cancelled input hook block a later notification", async () => {
  const { native, input } = fixture();
  const oldHook = deferred();
  native.prompt.mockImplementationOnce(async (_text, options) => {
    await oldHook.promise;
    options?.preflightResult?.("started");
  });
  const old = input.promptWhenReady("Old");
  const rejected = expect(old).rejects.toThrow("aborted");
  await vi.advanceTimersByTimeAsync(0);
  await input.abort();
  await input.promptWhenReady("Fresh");
  await input.sendNotificationBatch([
    { customType: "test", content: "After fresh", display: true },
  ]);
  oldHook.resolve();
  await rejected;
  expect(native.sendCustomMessage).toHaveBeenCalledOnce();
});

it("cancels a started native run before returning an acceptance callback error", async () => {
  const { native, input } = fixture();
  const settled = deferred();
  native.abort.mockReturnValue(settled.promise);
  const failure = new Error("Acceptance failed");
  let rejected = false;
  const prompt = input
    .promptWhenReady("First request", {
      preflightResult: () => {
        throw failure;
      },
    })
    .catch((error: unknown) => {
      expect(error).toBe(failure);
      rejected = true;
    });
  await vi.advanceTimersByTimeAsync(0);
  expect(native.abort).toHaveBeenCalledOnce();
  expect(rejected).toBe(false);
  settled.resolve();
  await prompt;
  expect(rejected).toBe(true);
  await input.promptWhenReady("Next request");
  expect(native.prompt).toHaveBeenCalledTimes(2);
});

it.each(["prompt", "custom message"])(
  "releases queued input after a native %s throws before acceptance",
  async (mode) => {
    const { native, input } = fixture();
    const fail = () => {
      throw new Error("Input rejected");
    };
    if (mode === "prompt") native.prompt.mockImplementationOnce(fail);
    else native.sendCustomMessage.mockImplementationOnce(fail);
    const rejected =
      mode === "prompt"
        ? input.promptWhenReady("Rejected")
        : input.sendCustomMessage({
            customType: "test",
            content: "Rejected",
            display: true,
          });
    const rejection = expect(rejected).rejects.toThrow("Input rejected");
    const next = input.promptWhenReady("Next request");
    await Promise.all([rejection, next]);
    expect(native.prompt.mock.calls.at(-1)?.[0]).toBe("Next request");
  },
);

it("does not hold later input behind a custom message's entire model turn", async () => {
  const { native, input } = fixture();
  const completed = deferred();
  native.sendCustomMessage.mockImplementationOnce(() => completed.promise);
  const notification = input.sendCustomMessage(
    { customType: "test", content: "New result", display: true },
    { triggerTurn: true, deliverAs: "followUp" },
  );
  await input.promptWhenReady("Human steer", { streamingBehavior: "steer" });
  expect(native.sendCustomMessage).toHaveBeenCalledTimes(1);
  expect(native.prompt).toHaveBeenCalledTimes(1);
  completed.resolve();
  await notification;
});

it("waits for outstanding helpers and holds new input until manual compaction finishes", async () => {
  const { native, activity, input } = fixture();
  const summary = deferred<Awaited<ReturnType<AgentSession["compact"]>>>();
  activity.ready.mockReturnValue(false);
  native.compact.mockReturnValue(summary.promise);
  const compact = input.changeContextWhenIdle(() =>
    native.compact("Keep current findings"),
  );
  const prompt = input.promptWhenReady("Continue");
  await vi.advanceTimersByTimeAsync(40);
  expect(native.compact).not.toHaveBeenCalled();
  expect(native.prompt).not.toHaveBeenCalled();
  activity.ready.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(20);
  expect(native.compact).toHaveBeenCalledWith("Keep current findings");
  expect(native.prompt).not.toHaveBeenCalled();
  summary.resolve({} as Awaited<ReturnType<AgentSession["compact"]>>);
  await Promise.all([compact, prompt]);
  expect(native.prompt).toHaveBeenCalledTimes(1);
});

it("rejects aborted input during automatic compaction while fresh input still waits for cleanup", async () => {
  const { native, input } = fixture();
  native.isCompacting = true;
  let cancelled = false;
  const first = input.promptWhenReady("Old input").catch((error: unknown) => {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("aborted");
    cancelled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  await input.abort();
  const fresh = input.promptWhenReady("New input");
  await vi.advanceTimersByTimeAsync(40);
  expect(cancelled).toBe(true);
  expect(native.prompt).not.toHaveBeenCalled();
  native.isCompacting = false;
  await vi.advanceTimersByTimeAsync(20);
  await Promise.all([first, fresh]);
  expect(native.prompt.mock.calls.map(([text]) => text)).toEqual(["New input"]);
});

it("closes once, cancels each native operation, and rejects subsequent input", async () => {
  const { native, input } = fixture();
  const closing = input.close();
  expect(input.close()).toBe(closing);
  await closing;
  for (const cancel of [
    native.abortCompaction,
    native.abortBranchSummary,
    native.abortBash,
    native.abort,
  ])
    expect(cancel).toHaveBeenCalledTimes(1);
  await expect(input.promptWhenReady("After closing")).rejects.toThrow(
    "disposed",
  );
  await expect(
    input.sendCustomMessage({
      customType: "test",
      content: "After closing",
      display: true,
    }),
  ).rejects.toThrow("disposed");
  expect(native.prompt).not.toHaveBeenCalled();
  expect(native.sendCustomMessage).not.toHaveBeenCalled();
});

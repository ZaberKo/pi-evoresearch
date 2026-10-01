import type {
  AgentSession,
  AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionActivity } from "../../src/pi/session-activity.js";
import { deferred } from "../support/supervisor.js";

function fixture() {
  let listener!: (event: AgentSessionEvent) => void;
  const unsubscribe = vi.fn();
  const session = {
    isIdle: true,
    subscribe(callback: Parameters<AgentSession["subscribe"]>[0]) {
      listener = callback;
      return unsubscribe;
    },
  };
  const changed = vi.fn();
  const activity = new SessionActivity(session, changed);
  return {
    session,
    activity,
    changed,
    unsubscribe,
    emit: (type: AgentSessionEvent["type"]) =>
      listener({ type } as AgentSessionEvent),
  };
}

it("keeps preparation, overlapping steering and the full native turn busy", async () => {
  const f = fixture();
  const prepared = deferred<void>();
  const input = f.activity.run(() => prepared.promise);
  expect(f.changed.mock.calls).toEqual([[true]]);
  f.session.isIdle = false;
  f.emit("agent_start");
  await f.activity.run(async () => {});
  prepared.resolve();
  await input;
  f.emit("agent_end"); // Tools, overflow recovery and retries may still follow.
  expect(f.changed.mock.calls).toEqual([[true]]);
  f.session.isIdle = true;
  f.emit("agent_settled");
  expect(f.changed.mock.calls).toEqual([[true], [false]]);
});

it("observes plugin-started turns and compaction, but emits nothing after disposal", async () => {
  const f = fixture();
  f.session.isIdle = false;
  f.emit("agent_start");
  f.emit("compaction_start");
  f.emit("compaction_end");
  expect(f.changed.mock.calls).toEqual([[true]]);
  f.session.isIdle = true;
  f.emit("agent_settled");
  const blocked = deferred<void>();
  const input = f.activity.run(() => blocked.promise);
  f.activity.close();
  blocked.resolve();
  await input;
  expect(f.unsubscribe).toHaveBeenCalledOnce();
  expect(f.changed.mock.calls).toEqual([[true], [false], [true]]);
});

it("settles handled commands and rejected input without needing a native turn", async () => {
  const f = fixture();
  await f.activity.run(async () => {});
  await expect(
    f.activity.run(async () => {
      throw new Error("rejected");
    }),
  ).rejects.toThrow("rejected");
  expect(f.changed.mock.calls).toEqual([[true], [false], [true], [false]]);
});

it("releases cancelled preparation without affecting a newer input", async () => {
  const f = fixture();
  const cancelled = new AbortController();
  const oldHook = deferred<void>();
  const oldInput = f.activity.run(() => oldHook.promise, cancelled.signal);
  cancelled.abort();
  expect(f.changed.mock.calls).toEqual([[true], [false]]);

  const newHook = deferred<void>();
  const newInput = f.activity.run(() => newHook.promise);
  oldHook.resolve();
  await oldInput;
  expect(f.changed.mock.calls).toEqual([[true], [false], [true]]);
  newHook.resolve();
  await newInput;
  expect(f.changed.mock.calls).toEqual([[true], [false], [true], [false]]);
});

import { setImmediate as nextTick } from "node:timers/promises";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { SessionRef } from "../../src/protocol/index.js";
import { SessionPublisher } from "../../src/runner/session-publisher.js";
import { durableSessionReference } from "../../src/runner/lifecycle.js";
import { readRecordedSession } from "../../src/pi/session-records.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories("evo-publisher-");

function position(entry: string): SessionRef {
  return {
    file_path: "/session.jsonl",
    session_id: "session",
    leaf_id: entry,
    last_entry_id: entry,
    branch_hash: "a".repeat(64),
  };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  let ref: SessionRef | null = position("initial");
  const capture = vi.fn(async () => ref);
  const publish = vi.fn(async (_ref: SessionRef, _signal: AbortSignal) => {});
  const onError = vi.fn();
  const controller = new AbortController();
  const publisher = new SessionPublisher({
    capture,
    publish,
    onError,
    signal: controller.signal,
  });
  return {
    capture,
    publish,
    onError,
    controller,
    publisher,
    setPosition: (value: SessionRef | null) => {
      ref = value;
    },
  };
}

it("defers event capture until native append finishes and coalesces synchronous events", async () => {
  const f = fixture();
  f.publisher.changed();
  f.publisher.changed();
  expect(f.capture).not.toHaveBeenCalled();
  // Pi notifies message_end listeners before appending the message.
  f.setPosition(position("appended"));
  await nextTick();
  await f.publisher.stop();
  expect(f.capture).toHaveBeenCalledOnce();
  expect(f.publish).toHaveBeenCalledExactlyOnceWith(
    position("appended"),
    f.controller.signal,
  );
});

it("publishes the newest position after an in-flight save without overlapping requests", async () => {
  const f = fixture();
  const saving = gate();
  const started = gate();
  f.publish.mockImplementationOnce(async () => {
    started.resolve();
    await saving.promise;
  });
  f.publisher.changed();
  await started.promise;
  f.setPosition(position("middle"));
  f.publisher.changed();
  f.setPosition(position("latest"));
  f.publisher.changed();
  expect(f.publish).toHaveBeenCalledOnce();
  saving.resolve();
  await f.publisher.stop();
  expect(f.publish.mock.calls.map(([ref]) => ref.leaf_id)).toEqual([
    "initial",
    "latest",
  ]);
});

it("serializes explicit flushes with automatic saves and deduplicates identical positions", async () => {
  const f = fixture();
  const saving = gate();
  const started = gate();
  f.publish.mockImplementationOnce(async () => {
    started.resolve();
    await saving.promise;
  });
  f.publisher.changed();
  await started.promise;
  const acknowledged = f.publisher.flush();
  expect(f.publish).toHaveBeenCalledOnce();
  saving.resolve();
  expect(await acknowledged).toBe(true);
  await f.publisher.stop();
  expect(f.publish).toHaveBeenCalledOnce();
});

it("does not poll an empty session and retries when its first native message is appended", async () => {
  const f = fixture();
  f.setPosition(null);
  f.publisher.changed();
  await nextTick();
  await nextTick();
  expect(f.capture).toHaveBeenCalledOnce();
  expect(f.publish).not.toHaveBeenCalled();
  f.setPosition(position("first-message"));
  f.publisher.changed();
  await nextTick();
  await f.publisher.stop();
  expect(f.publish).toHaveBeenCalledOnce();
});

it("does not lose the first message when it arrives during an empty-file check", async () => {
  const f = fixture();
  const checking = gate();
  const started = gate();
  f.capture.mockImplementationOnce(async () => {
    started.resolve();
    await checking.promise;
    return null;
  });
  f.publisher.changed();
  await started.promise;
  f.setPosition(position("first-message"));
  f.publisher.changed();
  checking.resolve();
  await f.publisher.stop();
  expect(f.publish).toHaveBeenCalledExactlyOnceWith(
    position("first-message"),
    f.controller.signal,
  );
});

it("reports automatic failure and retries the unconfirmed position at explicit flush", async () => {
  const f = fixture();
  const failure = new Error("Publication failed");
  f.publish.mockRejectedValueOnce(failure);
  f.publisher.changed();
  await nextTick();
  expect(f.onError).toHaveBeenCalledExactlyOnceWith(failure);
  expect(await f.publisher.flush()).toBe(true);
  await f.publisher.stop();
  expect(f.publish).toHaveBeenCalledTimes(2);
});

it("drains cancelled ordinary saves before publishing final abort output with a cleanup signal", async () => {
  const f = fixture();
  const started = gate();
  f.publish.mockImplementationOnce(async (_ref, signal) => {
    started.resolve();
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  });
  f.publisher.changed();
  await started.promise;
  f.controller.abort(new Error("Stopped"));
  await f.publisher.stop();
  f.setPosition(position("abort-output"));
  const cleanupSignal = AbortSignal.timeout(1000);
  expect(await f.publisher.flush(cleanupSignal)).toBe(true);
  expect(f.publish.mock.calls.at(-1)).toEqual([
    position("abort-output"),
    cleanupSignal,
  ]);
});

it("cancels deferred saves on shutdown but still flushes direct manager writes explicitly", async () => {
  const f = fixture();
  f.publisher.changed();
  await f.publisher.stop();
  await nextTick();
  expect(f.capture).not.toHaveBeenCalled();
  f.setPosition(position("cleanup-entry"));
  expect(await f.publisher.flush()).toBe(true);
  f.publisher.changed();
  await nextTick();
  expect(f.publish).toHaveBeenCalledOnce();
});

it("publishes real Pi messages while a tool is still running, before agent settlement", async () => {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const started = gate();
  const release = gate();
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall("wait_for_release", {}), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Finished after release"),
  ]);
  const handle = await createResearchSession({
    role: "worker",
    cwd: root,
    configRoot: root,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Wait for release",
    customTools: [
      {
        name: "wait_for_release",
        label: "Wait",
        description: "Wait for the test to release this tool",
        parameters: Type.Object({}),
        async execute() {
          started.resolve();
          await release.promise;
          return {
            content: [{ type: "text" as const, text: "Released" }],
            details: {},
          };
        },
      },
    ],
  });
  const positions: SessionRef[] = [];
  const errors: unknown[] = [];
  const publisher = new SessionPublisher({
    capture: () => durableSessionReference(handle.manager),
    publish: async (ref) => {
      positions.push(ref);
    },
    signal: new AbortController().signal,
    onError: (error) => {
      errors.push(error);
    },
  });
  const unsubscribe = handle.session.subscribe((event) => {
    if (
      [
        "message_end",
        "entry_appended",
        "compaction_end",
        "agent_settled",
      ].includes(event.type)
    )
      publisher.changed();
  });
  const turn = handle.promptWhenReady(handle.initialPrompt);
  try {
    await started.promise;
    // No explicit flush: only the native message events can publish this position.
    await expect
      .poll(() => positions.at(-1)?.leaf_id)
      .toBe(handle.manager.getLeafId());
    expect(handle.session.isIdle).toBe(false);
    const recorded = readRecordedSession(positions.at(-1)!, root);
    expect(JSON.stringify(recorded)).toContain("wait_for_release");
    expect(JSON.stringify(recorded)).not.toContain("Finished after release");
    release.resolve();
    await turn;
    await publisher.flush();
    expect(positions.at(-1)?.leaf_id).toBe(handle.manager.getLeafId());
    expect(errors).toEqual([]);
  } finally {
    release.resolve();
    await turn;
    unsubscribe();
    await publisher.stop();
    await handle.dispose();
  }
});

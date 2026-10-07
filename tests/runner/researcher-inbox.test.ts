import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ResearcherInbox } from "../../src/runner/researcher-inbox.js";
import { SessionPublisher } from "../../src/runner/session-publisher.js";
import { durableSessionReference } from "../../src/runner/lifecycle.js";
import type { InboxMessage } from "../../src/protocol/index.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories("evo-researcher-inbox-");
async function fixture(started = true) {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const events: string[] = [];
  const command = vi.fn(async () => {
    events.push("dispatch");
  });
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([fauxAssistantMessage("Ready")]);
  const handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config: contextConfig,
    modelRuntime: await createContextRuntime(agentDir, fake.provider),
    initialPrompt: "Begin",
    extensionFactories: [
      (pi) => {
        pi.registerCommand("record_input", {
          description: "Record input",
          handler: command,
        });
      },
    ],
  });
  const publisher = new SessionPublisher({
    capture: () => durableSessionReference(handle.manager),
    publish: async () => {
      events.push("persist");
    },
    signal: new AbortController().signal,
    onError: () => {},
  });
  const acknowledge = vi.fn(async (_ids: string[]) => {
    events.push("acknowledge");
  });
  let closing = false;
  const errors: unknown[] = [];
  const inbox = new ResearcherInbox({
    handle,
    publisher,
    acknowledge,
    isClosing: () => closing,
    signal: new AbortController().signal,
    onError: (error) => errors.push(error),
  });
  onTestFinished(async () => {
    await handle.dispose();
    await inbox.drain();
    await publisher.stop();
  });
  if (started) await handle.promptWhenReady(handle.initialPrompt);
  return {
    handle,
    inbox,
    publisher,
    acknowledge,
    events,
    command,
    errors,
    close: () => {
      closing = true;
    },
  };
}
function input(id = "input-one"): InboxMessage {
  return {
    research_id: "research",
    message_id: id,
    role: "researcher",
    worker_id: null,
    kind: "user",
    mode: "queue",
    text: "/record_input",
    created_at: 1,
    acknowledged_at: null,
  };
}

it("persists and acknowledges a native command before dispatch, without replaying a recorded attempt", async () => {
  const f = await fixture();
  await f.inbox.deliver([input()]);
  await f.inbox.drain();
  expect(f.events.slice(0, 3)).toEqual(["persist", "acknowledge", "dispatch"]);
  expect(f.command).toHaveBeenCalledOnce();
  await f.inbox.deliver([input()]);
  await f.inbox.drain();
  expect(f.command).toHaveBeenCalledOnce();
  expect(f.errors).toEqual([]);
});

it("leaves early input pending until Pi has created its native file", async () => {
  const f = await fixture(false);
  await f.inbox.deliver([input()]);
  expect(f.command).not.toHaveBeenCalled();
  expect(f.acknowledge).not.toHaveBeenCalled();
  await f.handle.promptWhenReady(f.handle.initialPrompt);
  await f.inbox.deliver([input()]);
  await f.inbox.drain();
  expect(f.command).toHaveBeenCalledOnce();
});

it("does not execute or acknowledge input if publishing its attempt fails", async () => {
  const f = await fixture();
  vi.spyOn(f.publisher, "flush").mockRejectedValueOnce(
    new Error("Cannot persist input"),
  );
  await expect(f.inbox.deliver([input()])).rejects.toThrow(
    "Cannot persist input",
  );
  expect(f.command).not.toHaveBeenCalled();
  expect(f.acknowledge).not.toHaveBeenCalled();
});

it("acknowledges recorded input while closing, leaving new input for the successor", async () => {
  const f = await fixture();
  await f.inbox.deliver([input()]);
  await f.inbox.drain();
  f.acknowledge.mockClear();
  f.close();
  await f.inbox.deliver([input(), input("new-input")]);
  expect(f.acknowledge).toHaveBeenCalledExactlyOnceWith(["input-one"]);
  expect(f.command).toHaveBeenCalledOnce();
});

it("records rejected input in the conversation without retrying it", async () => {
  const f = await fixture();
  const message = { ...input(), text: "/missing_command" };
  await f.inbox.deliver([message]);
  await f.inbox.drain();
  const errors = f.handle.manager
    .getBranch()
    .filter(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === "evoresearch-input-error",
    );
  expect(JSON.stringify(errors)).toContain(
    "Input was not completed: Unsupported command in the research panel: /missing_command",
  );
  expect(f.errors).toEqual([]);
  await f.inbox.deliver([message]);
  await f.inbox.drain();
  expect(
    f.handle.manager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "evoresearch-input-error",
      ),
  ).toHaveLength(1);
  expect(f.command).not.toHaveBeenCalled();
});

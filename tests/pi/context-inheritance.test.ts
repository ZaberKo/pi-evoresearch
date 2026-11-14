import { expect, it } from "vitest";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  initializeWorkerContext,
  reference,
  readRecordedSession,
} from "../../src/pi/context.js";
import {
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("starts a new Worker with a compaction and its own task, without copying the parent's fixed history", async () => {
  const root = directory(),
    parent = source(root),
    fixed = reference(parent);
  parent.appendMessage({
    role: "user",
    content: "SECRET FUTURE RESULT",
    timestamp: Date.now(),
  });
  const original = readFileSync(parent.getSessionFile()!, "utf8");
  const child = SessionManager.create(
    join(root, "worktree"),
    join(root, "child"),
  );
  let input = "";
  await initializeWorkerContext({
    manager: child,
    source: fixed,
    cwd: root,
    summarize: async (request) => {
      input = JSON.stringify(request.messages);
      return "Parent code findings";
    },
    facts: "worker=abc metric=0.123456789",
  });
  expect(input).toContain("Recent important discussion");
  expect(input).not.toContain("SECRET FUTURE RESULT");
  expect(child.getSessionId()).not.toBe(parent.getSessionId());
  expect(child.getHeader()?.parentSession).toBeUndefined();
  const compact = child.getEntries()[0]!;
  expect(compact).toMatchObject({
    type: "compaction",
    parentId: null,
    firstKeptEntryId: compact.id,
    details: { purpose: "initial-inheritance", role: "worker" },
  });
  expect(child.getEntries()).toHaveLength(1);
  // Pi buffers setup and compaction until the first actual task is recorded.
  expect(existsSync(child.getSessionFile()!)).toBe(false);
  const prompt = JSON.stringify(child.buildSessionContext().messages);
  expect(prompt).toContain("Parent code findings");
  expect(prompt).toContain("metric=0.123456789");
  expect(child.buildSessionContext().messages).toHaveLength(1);
  child.appendMessage({
    role: "user",
    content: "Implement new assignment",
    timestamp: Date.now(),
  });
  const disk = readFileSync(child.getSessionFile()!, "utf8");
  expect(disk).not.toContain("SECRET FUTURE RESULT");
  expect(disk).not.toContain("Recent important discussion");
  expect(disk).not.toContain(parent.getSessionId());
  expect(disk).toContain("Implement new assignment");
  expect(readFileSync(parent.getSessionFile()!, "utf8")).toBe(original);
  expect(SessionManager.open(child.getSessionFile()!).getEntries()).toEqual(
    child.getEntries(),
  );
  // The child's history and model context do not require the parent's file.
  unlinkSync(parent.getSessionFile()!);
  expect(
    readRecordedSession(reference(child), root).manager.getEntries(),
  ).toEqual(child.getEntries());
});

it("summarizes the parent's previous compact and retained tail without saving either in the child", async () => {
  const root = directory(),
    parent = source(root);
  const keep = parent
    .getBranch()
    .find(
      (e) =>
        e.type === "message" &&
        e.message.role === "user" &&
        e.message.content === "Recent important discussion",
    )!;
  parent.appendCompaction(
    "ESSENTIAL PREVIOUS IMPLEMENTATION KNOWLEDGE",
    keep.id,
    1000,
  );
  parent.appendMessage({
    role: "user",
    content: "New debugging observation after compact",
    timestamp: Date.now(),
  });
  parent.appendMessage(fauxAssistantMessage("Final parent findings"));
  const child = SessionManager.create(root, join(root, "child"));
  let input = "";
  await initializeWorkerContext({
    manager: child,
    source: reference(parent),
    cwd: root,
    summarize: async (request) => {
      input = JSON.stringify(request.messages);
      return "Combined inheritance memory";
    },
  });
  expect(input).toContain("ESSENTIAL PREVIOUS IMPLEMENTATION KNOWLEDGE");
  expect(input).toContain("Recent important discussion");
  expect(input).toContain("New debugging observation after compact");
  expect(input).not.toContain("Initial research discussion");
  expect(child.getEntries()).toHaveLength(1);
  expect(JSON.stringify(child.getEntries())).toContain(
    "Combined inheritance memory",
  );
  expect(JSON.stringify(child.getEntries())).not.toContain(
    "New debugging observation after compact",
  );
});

it("keeps each generation's history independent instead of growing with its ancestors", async () => {
  const root = directory();
  let parent = source(root);
  for (let generation = 1; generation <= 20; generation++) {
    const child = SessionManager.create(
      root,
      join(root, "generation-" + generation),
    );
    let input = "";
    await initializeWorkerContext({
      manager: child,
      source: reference(parent),
      cwd: root,
      summarize: async (request) => {
        input = JSON.stringify(request.messages);
        return `Implementation findings for generation ${generation}`;
      },
    });
    if (generation > 1) {
      expect(input).toContain(`OWN_TASK_${generation - 1}`);
      expect(input).not.toContain(`OWN_TASK_${generation - 2}`);
    }
    child.appendMessage({
      role: "user",
      content: `OWN_TASK_${generation}`,
      timestamp: Date.now(),
    });
    child.appendMessage(fauxAssistantMessage(`Own result ${generation}`));
    const entries = child.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.type)).toEqual([
      "compaction",
      "message",
      "message",
    ]);
    expect(JSON.stringify(entries)).not.toContain(`OWN_TASK_${generation - 1}`);
    expect(SessionManager.open(child.getSessionFile()!).getEntries()).toEqual(
      entries,
    );
    parent = child;
  }
});

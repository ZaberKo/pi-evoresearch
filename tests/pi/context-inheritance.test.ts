import { expect, it } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  initializeWorkerContext,
  openFixedBranch,
  reference,
} from "../../src/pi/context.js";
import {
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("extracts only the fixed branch and gives a Worker one initial compaction", async () => {
  const root = directory(),
    parent = source(root),
    fixed = reference(parent);
  parent.appendMessage({
    role: "user",
    content: "SECRET FUTURE RESULT",
    timestamp: Date.now(),
  });
  const childDir = join(root, "child-sessions");
  mkdirSync(childDir);
  const child = openFixedBranch(fixed, join(root, "worktree"), childDir);
  expect(child.getSessionId()).not.toBe(parent.getSessionId());
  await initializeWorkerContext({
    manager: child,
    summarize: async () => "Parent code findings",
    summaryTokens: 512,
    facts: "worker=abc metric=0.123456789",
  });
  const disk = readFileSync(child.getSessionFile()!, "utf8");
  expect(disk).not.toContain("SECRET FUTURE RESULT");
  expect(disk).toContain("Recent important discussion");
  const prompt = JSON.stringify(child.buildSessionContext().messages);
  expect(prompt).toContain("Parent code findings");
  expect(prompt).toContain("metric=0.123456789");
  expect(child.buildSessionContext().messages).toHaveLength(1);
  child.appendMessage({
    role: "user",
    content: "Implement new assignment",
    timestamp: Date.now(),
  });
  expect(JSON.stringify(child.buildSessionContext().messages)).toContain(
    "Implement new assignment",
  );
  expect(prompt).not.toContain("Recent important discussion");
  expect(
    child.getEntries().filter((e) => e.type === "compaction"),
  ).toHaveLength(1);
});

it("Worker inheritance includes the previous compact summary and all retained tail messages", async () => {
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
  const out = join(root, "child");
  mkdirSync(out);
  const child = openFixedBranch(reference(parent), root, out);
  let input = "";
  await initializeWorkerContext({
    manager: child,
    summarize: async (request) => {
      input = request.conversation;
      return "Combined inheritance memory";
    },
    summaryTokens: 512,
  });
  expect(input).toContain("ESSENTIAL PREVIOUS IMPLEMENTATION KNOWLEDGE");
  expect(input).toContain("Recent important discussion");
  expect(input).toContain("New debugging observation after compact");
  expect(input).not.toContain("Initial research discussion");
  const prompt = JSON.stringify(child.buildSessionContext().messages);
  expect(prompt).toContain("Combined inheritance memory");
  expect(prompt).not.toContain("Recent important discussion");
});

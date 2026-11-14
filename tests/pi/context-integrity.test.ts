import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  assertClosedBranch,
  initializeWorkerContext,
  reference,
  readRecordedSession,
  completeLaunchSnapshot,
  prepareReviewerBackground,
  recordedLaunchResult,
} from "../../src/pi/context.js";
import type { SessionRef } from "../../src/protocol/index.js";
import {
  createContextSource as source,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("does not let an old missing return block a newer completed launch or its Reviewer reference", async () => {
  const root = directory(),
    parent = source(root);
  parent.appendMessage(
    fauxAssistantMessage(fauxToolCall("launch_worker", {}, { id: "old" }), {
      stopReason: "toolUse",
    }),
  );
  parent.appendMessage({
    role: "user",
    content: "Research has resumed",
    timestamp: Date.now(),
  });
  parent.appendMessage(
    fauxAssistantMessage(fauxToolCall("launch_worker", {}, { id: "new" }), {
      stopReason: "toolUse",
    }),
  );
  const ref = reference(parent);
  const resultId = parent.appendMessage({
    role: "toolResult",
    toolCallId: "new",
    toolName: "launch_worker",
    content: [{ type: "text", text: "NEW_WORKER_ACCEPTED" }],
    isError: false,
    timestamp: Date.now(),
  });
  parent.appendMessage(fauxAssistantMessage("LATER_DISCUSSION"));
  const snapshot = completeLaunchSnapshot(ref, root)!;
  expect(snapshot.leaf_id).toBe(resultId);
  const background = await prepareReviewerBackground({
    source: snapshot,
    cwd: root,
    summarize: async () => "Reference",
    keepRecentTokens: 20000,
  });
  expect(background.recentConversation).toContain("NEW_WORKER_ACCEPTED");
  expect(background.recentConversation).not.toContain("LATER_DISCUSSION");
});

it("never treats a previous call's result as acknowledgement of a reused native ID", () => {
  const root = directory(),
    parent = source(root);
  const call = () =>
    parent.appendMessage(
      fauxAssistantMessage(
        fauxToolCall("launch_worker", {}, { id: "reused" }),
        { stopReason: "toolUse" },
      ),
    );
  const result = () =>
    parent.appendMessage({
      role: "toolResult",
      toolCallId: "reused",
      toolName: "launch_worker",
      content: [{ type: "text", text: "Accepted" }],
      isError: false,
      timestamp: Date.now(),
    });
  call();
  result();
  parent.appendMessage({
    role: "user",
    content: "Another proposal",
    timestamp: Date.now(),
  });
  call();
  const ref = reference(parent),
    requestId = "launch:" + ref.session_id + ":reused";
  expect(recordedLaunchResult(ref, root, requestId)).toBe("pending");
  result();
  expect(recordedLaunchResult(ref, root, requestId)).toBe("succeeded");
});

it("rejects unfinished tool-call source boundaries but accepts the matching tool result", async () => {
  const root = directory(),
    parent = source(root),
    out = join(root, "child");
  mkdirSync(out);
  const call = fauxToolCall("read", { path: "assignment.md" });
  parent.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  const child = SessionManager.create(root, out);
  const inherit = () =>
    initializeWorkerContext({
      manager: child,
      source: reference(parent),
      cwd: root,
      summarize: async () => "Parent findings",
    });
  await expect(inherit()).rejects.toThrow("unfinished tool interaction");
  expect(child.getEntries()).toHaveLength(0);
  parent.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: "read",
    content: [{ type: "text", text: "assignment" }],
    isError: false,
    timestamp: Date.now(),
  });
  await expect(inherit()).resolves.toBeUndefined();
  expect(child.getSessionId()).not.toBe(parent.getSessionId());
});

it("does not rewrite empty or unsupported source files while validating a reference", () => {
  const root = directory(),
    empty = join(root, "empty.jsonl");
  writeFileSync(empty, "");
  expect(() =>
    readRecordedSession(
      {
        file_path: empty,
        session_id: "original",
        leaf_id: "leaf",
        last_entry_id: "leaf",
        branch_hash: "0".repeat(64),
      },
      root,
    ),
  ).toThrow("empty");
  expect(readFileSync(empty, "utf8")).toBe("");
  const unsupported = join(root, "unsupported.jsonl");
  const original =
    JSON.stringify({
      type: "session",
      version: 2,
      id: "original",
      cwd: root,
      timestamp: new Date().toISOString(),
    }) + "\n";
  writeFileSync(unsupported, original);
  expect(() =>
    readRecordedSession(
      {
        file_path: unsupported,
        session_id: "original",
        leaf_id: "leaf",
        last_entry_id: "leaf",
        branch_hash: "0".repeat(64),
      },
      root,
    ),
  ).toThrow("Unsupported native session format");
  expect(readFileSync(unsupported, "utf8")).toBe(original);
});

it("Worker inheritance reads the fixed history after the parent moves to a different branch", async () => {
  const root = directory(),
    parent = source(root),
    fixed = reference(parent),
    branchPoint = parent.getBranch()[0]!.id;
  parent.branch(branchPoint);
  parent.appendMessage(fauxAssistantMessage("A different future branch"));
  const out = join(root, "child");
  mkdirSync(out);
  const child = SessionManager.create(root, out);
  let input = "";
  await initializeWorkerContext({
    manager: child,
    source: fixed,
    cwd: root,
    summarize: async (request) => {
      input = JSON.stringify(request.messages);
      return "Fixed parent findings";
    },
  });
  expect(input).toContain("Recent decision retained verbatim");
  expect(input).not.toContain("A different future branch");
  expect(JSON.stringify(child.getEntries())).not.toContain(
    "Recent decision retained verbatim",
  );
});

it("rejects incomplete or malformed recorded hashes without rewriting the source", () => {
  const root = directory();
  const parent = source(root);
  const fixed = reference(parent);
  const before = readFileSync(fixed.file_path, "utf8");
  for (const branch_hash of [undefined, "", "not-a-hash"]) {
    const invalid = { ...fixed, branch_hash } as unknown as SessionRef;
    expect(() => readRecordedSession(invalid, root)).toThrow(
      "valid branch hash",
    );
    expect(readFileSync(fixed.file_path, "utf8")).toBe(before);
  }
});

it("detects same-ID transcript edits without creating a replacement branch", () => {
  const root = directory(),
    parent = source(root),
    fixed = reference(parent),
    path = parent.getSessionFile()!;
  expect(fixed.branch_hash).toMatch(/^[a-f0-9]{64}$/);
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace(
      "Recent decision retained verbatim",
      "Changed research decision",
    ),
  );
  expect(() => readRecordedSession(fixed, root)).toThrow("content has changed");
});

it("rejects unclosed source interactions and orphan results using native session entries", () => {
  const root = directory(),
    manager = SessionManager.create(root, join(root, "sessions"));
  manager.appendMessage(
    fauxAssistantMessage(fauxToolCall("read", { path: "x" }, { id: "call" }), {
      stopReason: "toolUse",
    }),
  );
  expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
    "unfinished tool",
  );
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "unknown",
    toolName: "read",
    content: [{ type: "text", text: "value" }],
    isError: false,
    timestamp: Date.now(),
  });
  expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
    "without its call",
  );
});

it("does not accept one result as closing two calls with the same pending ID", () => {
  const root = directory(),
    manager = SessionManager.create(root, join(root, "sessions"));
  manager.appendMessage(
    fauxAssistantMessage(
      [
        fauxToolCall("read", { path: "a" }, { id: "duplicate" }),
        fauxToolCall("read", { path: "b" }, { id: "duplicate" }),
      ],
      { stopReason: "toolUse" },
    ),
  );
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "duplicate",
    toolName: "read",
    content: [{ type: "text", text: "a" }],
    isError: false,
    timestamp: Date.now(),
  });
  expect(() => assertClosedBranch(manager, manager.getLeafId()!)).toThrow(
    "duplicate pending",
  );
});

it("reads live context through a native in-memory snapshot without repairing a partial tail", async () => {
  const root = directory(),
    parent = source(root),
    ref = reference(parent);
  const original = readFileSync(ref.file_path);
  const partial = Buffer.concat([
    original,
    Buffer.from('{"type":"message","id":"pending"'),
  ]);
  writeFileSync(ref.file_path, partial);
  const saved = readRecordedSession(ref, root);
  expect(saved.manager.getEntries().at(-1)?.id).toBe(ref.last_entry_id);
  expect(saved.manager.getSessionFile()).toBeUndefined();
  expect(saved.manager.getBranch(ref.leaf_id!)).toEqual(parent.getBranch());
  expect(completeLaunchSnapshot(ref, root)).toEqual(ref);
  const background = await prepareReviewerBackground({
    source: ref,
    cwd: root,
    summarize: async () => "Research context",
    keepRecentTokens: 10000,
  });
  expect(background.recentConversation).toContain(
    "Recent decision retained verbatim",
  );
  expect(readFileSync(ref.file_path)).toEqual(partial);
  const child = SessionManager.create(root, join(root, "child"));
  await initializeWorkerContext({
    manager: child,
    source: ref,
    cwd: root,
    summarize: async () => "Fixed parent findings",
  });
  expect(child.getEntries()).toHaveLength(1);
  expect(readFileSync(ref.file_path)).toEqual(partial);
});

it("rejects an incomplete recorded entry and malformed records before the boundary", () => {
  const root = directory(),
    parent = source(root),
    ref = reference(parent);
  const original = readFileSync(ref.file_path, "utf8");
  writeFileSync(ref.file_path, original.trimEnd());
  expect(() => readRecordedSession(ref, root)).toThrow(
    "history boundary is missing or incomplete",
  );
  writeFileSync(ref.file_path, original + "{broken}\n");
  expect(() =>
    readRecordedSession({ ...ref, last_entry_id: "missing" }, root),
  ).toThrow("damaged JSONL record");
  expect(readFileSync(ref.file_path, "utf8")).toBe(original + "{broken}\n");
});

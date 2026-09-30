import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  modelContextEntries,
  sessionBranch,
} from "../../src/pi/context-entries.js";
import { openRecordedSession, reference } from "../../src/pi/context.js";

const roots: string[] = [];
afterEach(() =>
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true })),
);
function message(id: string, parentId: string | null): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: id, timestamp: Date.now() },
  };
}

it("rejects a missing recorded leaf instead of showing a different conversation", () => {
  const entries = [message("root", null), message("latest", "root")];
  expect(() => modelContextEntries(entries, "missing")).toThrow("missing");
  expect(modelContextEntries(entries, null)).toEqual([]);
  expect(modelContextEntries(entries, "root").map((e) => e.id)).toEqual([
    "root",
  ]);
});

it.each([
  ["cycle", [message("a", "b"), message("b", "a")]],
  ["missing", [message("a", "absent")]],
  ["Duplicate", [message("a", null), message("a", null)]],
] as const)(
  "rejects %s in a JSONL branch before calling native traversal",
  (error, entries) => {
    expect(() => sessionBranch(entries)).toThrow(error);
  },
);

it("refuses cyclic on-disk recovery without hanging or modifying the source", () => {
  const root = mkdtempSync(join(tmpdir(), "evo-session-branch-"));
  roots.push(root);
  const session = SessionManager.create(root, root);
  const first = session.appendMessage({
    role: "user",
    content: "Start",
    timestamp: Date.now(),
  });
  session.appendMessage(fauxAssistantMessage("Reply"));
  const ref = reference(session);
  const lines = readFileSync(ref.file_path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  lines.find((e) => e.id === first).parentId = ref.leaf_id;
  const damaged = lines.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(ref.file_path, damaged);
  expect(() => openRecordedSession(ref, root, root)).toThrow("cycle");
  expect(readFileSync(ref.file_path, "utf8")).toBe(damaged);
});

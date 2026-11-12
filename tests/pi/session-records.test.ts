import { useTestHttps } from "../support/https.js";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  reference,
  readRecordedSession,
} from "../../src/pi/session-records.js";
import { readSessionLog } from "../../src/server/session-log.js";
import { httpFixture } from "../support/http-server.js";
import { useContextDirectories } from "../support/pi-context.js";

useTestHttps();

const directory = useContextDirectories();
function source() {
  const cwd = directory();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const root = manager.appendMessage({
    role: "user",
    content: "Original request",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Earlier branch reply"));
  return { cwd, manager, root };
}

it("keeps the history end distinct from a branch moved back to an earlier leaf", async () => {
  const { cwd, manager, root } = source();
  const end = manager.getLeafId();
  manager.branch(root);
  const ref = reference(manager);
  expect(ref).toMatchObject({ leaf_id: root, last_entry_id: end });
  const f = await httpFixture();
  const { seq } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = ref;
    },
  );
  manager.appendMessage(fauxAssistantMessage("Future branch reply"));
  const read = (view: string) =>
    readSessionLog(f.store, f.service.researchId, {
      target: "researcher",
      seq,
      view,
      before: null,
    });
  const history = await read("history"),
    context = await read("context");
  expect(JSON.stringify(history)).toContain("Earlier branch reply");
  expect(JSON.stringify(context)).not.toContain("Earlier branch reply");
  expect(JSON.stringify(history)).not.toContain("Future branch reply");
  expect(JSON.stringify(context)).toContain("Original request");
  expect(readRecordedSession(ref, cwd).manager.getEntries().at(-1)?.id).toBe(
    end,
  );
});

it("does not depend on byte positions or parse later complete or torn records", () => {
  const { cwd, manager } = source();
  const ref = reference(manager);
  const original = readFileSync(ref.file_path, "utf8");
  const expected = readRecordedSession(ref, cwd).manager.getEntries();
  // The same native records have different physical offsets (blank lines, CRLF).
  const reformatted =
    original
      .split("\n")
      .filter(Boolean)
      .map((line) => `  ${line}  `)
      .join("\r\n\r\n") + "\r\n";
  writeFileSync(ref.file_path, reformatted);
  appendFileSync(ref.file_path, "{broken future record}\n{unfinished");
  const before = readFileSync(ref.file_path);
  expect(readRecordedSession(ref, cwd).manager.getEntries()).toEqual(expected);
  expect(readFileSync(ref.file_path)).toEqual(before);
});

it("rejects missing boundaries, missing ancestors, and changed branch content", () => {
  const { cwd, manager } = source();
  const ref = reference(manager);
  expect(() =>
    readRecordedSession({ ...ref, last_entry_id: "absent" }, cwd),
  ).toThrow("history boundary is missing");
  expect(() => readRecordedSession({ ...ref, leaf_id: "absent" }, cwd)).toThrow(
    "leaf is missing",
  );
  const original = readFileSync(ref.file_path, "utf8");
  writeFileSync(
    ref.file_path,
    original.replace("Earlier branch reply", "Changed branch reply"),
  );
  expect(() => readRecordedSession(ref, cwd)).toThrow(
    "branch content has changed",
  );
});

it("validates later identities before opening a whole file, while a saved prefix stays readable", () => {
  const { cwd, manager } = source();
  const ref = reference(manager);
  const last = manager.getEntries().at(-1)!;
  appendFileSync(ref.file_path, JSON.stringify(last) + "\n");
  expect(readRecordedSession(ref, cwd).manager.getEntries()).toHaveLength(2);
  for (const scope of ["available", "complete"] as const) {
    expect(() => readRecordedSession(ref, cwd, { scope })).toThrow(
      "Duplicate native session entry ID",
    );
  }
});

import { useTestHttps } from "../support/https.js";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as records from "../../src/pi/session-records.js";
import { SessionLogReader } from "../../src/server/session-log.js";
import { httpFixture } from "../support/http-server.js";
import { useContextDirectories } from "../support/pi-context.js";

useTestHttps();

const directory = useContextDirectories();
afterEach(() => vi.restoreAllMocks());

it("reuses a verified history/context projection and invalidates it when the source changes", async () => {
  const cwd = directory();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Original request",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Saved reply"));
  const ref = records.reference(manager);
  const f = await httpFixture();
  const { seq } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = ref;
    },
  );
  const parse = vi.spyOn(records, "readRecordedSessionAsync");
  const reader = new SessionLogReader(f.store, f.service.researchId);
  const options = { target: "researcher", seq, view: "history", before: null };
  const history = await reader.read(options);
  const context = await reader.read({ ...options, view: "context" });
  expect(history.entries).toEqual(context.entries);
  expect(parse).toHaveBeenCalledTimes(1);

  appendFileSync(ref.file_path, "{torn future record");
  expect((await reader.read(options)).entries).toEqual(history.entries);
  expect(parse).toHaveBeenCalledTimes(2);

  const contents = readFileSync(ref.file_path, "utf8");
  writeFileSync(ref.file_path, contents.replace("Saved reply", "Other reply"));
  await expect(reader.read(options)).rejects.toThrow(
    "branch content has changed",
  );
  writeFileSync(ref.file_path, contents);
  expect((await reader.read(options)).entries).toEqual(history.entries);
});

it("never reuses a newer session boundary when reading an earlier event", async () => {
  const cwd = directory();
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Original request",
    timestamp: Date.now(),
  });
  manager.appendMessage(fauxAssistantMessage("Earlier reply"));
  const f = await httpFixture();
  const { seq: earlier } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = records.reference(manager);
    },
  );
  manager.appendMessage(fauxAssistantMessage("Later reply"));
  const { seq: later } = f.store.mutate(
    f.service.researchId,
    "session_updated",
    (m) => {
      m.research.researcher_session = records.reference(manager);
    },
  );
  const reader = new SessionLogReader(f.store, f.service.researchId);
  const options = { target: "researcher", view: "history", before: null };
  expect(
    JSON.stringify(await reader.read({ ...options, seq: later })),
  ).toContain("Later reply");
  expect(
    JSON.stringify(await reader.read({ ...options, seq: earlier })),
  ).not.toContain("Later reply");
});

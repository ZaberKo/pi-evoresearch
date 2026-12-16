import { afterEach, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  appendFileSync,
  writeFileSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  helperSessionType,
  usageScopeType,
  sessionUsage,
  sessionUsageRecords,
  usageFromRecords,
} from "../../src/pi/usage.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import { reference } from "../../src/pi/session-records.js";

const directories: string[] = [];
function manager() {
  const directory = mkdtempSync(join(tmpdir(), "evo-usage-"));
  directories.push(directory);
  const manager = SessionManager.create(directory, directory);
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  return manager;
}
afterEach(() => {
  vi.useRealTimers();
  directories
    .splice(0)
    .forEach((path) => rmSync(path, { recursive: true, force: true }));
});
function usage(input = 10, output = 2, cacheRead = 20, cacheWrite = 5) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
function reply(manager: SessionManager, tokens = usage()) {
  manager.appendMessage({ ...fauxAssistantMessage("Reply"), usage: tokens });
}
it("keeps pre-reply usage out of context and retains a single native header after first reply and reopen", async () => {
  const session = manager();
  session.appendUsage("research_summary", "faux", "test", usage());
  session.appendCompaction("Summary", null, 100, { purpose: "refresh" }, true);
  expect(session.buildSessionContext().messages).toHaveLength(1);
  expect(JSON.stringify(session.buildSessionContext())).not.toContain(
    "research_summary",
  );
  const reader = new ResearchUsageReader();
  expect((await reader.read([], [session])).total_tokens).toBe(37);
  reply(session, usage(3, 4, 0, 0));
  const path = session.getSessionFile()!;
  const lines = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines[0]).toMatchObject({
    type: "session",
    id: session.getSessionId(),
  });
  expect(lines.filter((line) => line.type === "session")).toHaveLength(1);
  const restored = SessionManager.open(path);
  expect(
    sessionUsage(restored.getSessionId(), restored.getEntries()).usage
      .total_tokens,
  ).toBe(44);
  expect((await new ResearchUsageReader().read([path])).total_tokens).toBe(44);
});
it("counts parent and child summaries once and excludes helper tool-result aggregates", async () => {
  const parent = manager();
  reply(parent);
  parent.appendUsage("research_summary", "faux", "test", usage());
  parent.appendCompaction("Summary", null, 200, {}, true);
  const parentPath = parent.getSessionFile()!;
  const child = manager();
  child.appendCompaction(
    "Inherited findings",
    null,
    200,
    { purpose: "initial-inheritance" },
    true,
  );
  reply(child, usage(100, 10, 0, 0));
  const helper = manager();
  reply(helper, usage(0, 3, 30, 0));
  parent.appendCustomEntry(helperSessionType, {
    file_path: helper.getSessionFile(),
  });
  parent.appendCustomEntry("evoresearch.helper_tool_usage", {
    tool_call_id: "helper",
    usage: usage(0, 3, 30, 0),
  });
  parent.appendMessage({
    role: "toolResult",
    toolCallId: "helper",
    toolName: "subagent",
    content: [],
    isError: false,
    timestamp: Date.now(),
    usage: usage(0, 3, 30, 0),
  });
  // Repeated helper references and root paths must not multiply its usage.
  child.appendCustomEntry(helperSessionType, {
    file_path: helper.getSessionFile(),
  });
  const reader = new ResearchUsageReader();
  const total = await reader.read([
    parentPath,
    child.getSessionFile()!,
    parentPath,
  ]);
  expect(total).toMatchObject({
    total_tokens: 217,
    cache_read: 70,
    input: 120,
    output: 17,
    cache_write: 10,
    incomplete: false,
  });
  expect(total.cache_hit_rate).toBe(70 / 200);
  reply(helper, usage(2, 1, 0, 0));
  expect(
    (await reader.read([parentPath, child.getSessionFile()!])).total_tokens,
  ).toBe(220);
});
it("counts helpers discovered in a partial batch and rechecks removed or restored files", async () => {
  const parent = manager();
  const helper = manager();
  reply(parent);
  reply(helper);
  const helperPath = helper.getSessionFile()!;
  parent.appendCustomEntry(helperSessionType, { file_path: helperPath });
  const paths = [parent.getSessionFile()!];
  for (let i = 0; i < 34; i++) {
    const session = manager();
    reply(session);
    paths.push(session.getSessionFile()!);
  }
  paths.push(paths[0]!);
  const reader = new ResearchUsageReader();
  const complete = { total_tokens: 36 * 37, incomplete: false };
  expect(await reader.read(paths)).toMatchObject(complete);
  const saved = readFileSync(helperPath);
  rmSync(helperPath);
  expect(await reader.read(paths)).toMatchObject({
    total_tokens: 35 * 37,
    incomplete: true,
  });
  writeFileSync(helperPath, saved);
  expect(await reader.read(paths)).toMatchObject(complete);
});

it("includes Pi native compaction usage and flags missing helper records", async () => {
  const session = manager();
  reply(session, usage(0, 0, 0, 0));
  session.appendCompaction(
    "Native summary",
    null,
    100,
    undefined,
    false,
    usage(),
  );
  const total = await new ResearchUsageReader().read([
    session.getSessionFile()!,
  ]);
  expect(total.total_tokens).toBe(37);
  expect(total.cache_hit_rate).toBe(20 / 35);
  session.appendCustomEntry(helperSessionType, {
    file_path: join(session.getSessionDir(), "missing.jsonl"),
  });
  expect(
    (await new ResearchUsageReader().read([session.getSessionFile()!]))
      .incomplete,
  ).toBe(true);
});

it.each(["{damaged}\n", '{"type":"usage"'])(
  "marks skipped or partial records as incomplete while preserving known usage (%s)",
  async (suffix) => {
    const session = manager();
    reply(session);
    appendFileSync(session.getSessionFile()!, suffix);
    expect(
      await new ResearchUsageReader().read([session.getSessionFile()!]),
    ).toMatchObject({ total_tokens: 37, incomplete: true });
  },
);

it("bounds primary sessions by published refs and helpers by event time", async () => {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  const parent = manager();
  reply(parent);
  const initial = reference(parent);
  vi.setSystemTime(start + 1000);
  const helper = manager();
  reply(helper, usage(1, 2, 0, 0));
  parent.appendCustomEntry(helperSessionType, {
    file_path: helper.getSessionFile(),
  });
  const withHelper = reference(parent);
  vi.setSystemTime(start + 2000);
  parent.appendUsage("summary", "faux", "test", usage(2, 3, 0, 0));
  parent.appendCompaction(
    "Native summary",
    null,
    100,
    undefined,
    false,
    usage(3, 4, 0, 0),
  );
  parent.appendCustomEntry("evoresearch.helper_tool_usage", {
    tool_call_id: "helper",
    usage: usage(1, 2, 0, 0),
  });
  parent.appendMessage({
    role: "toolResult",
    toolCallId: "helper",
    toolName: "subagent",
    content: [],
    isError: false,
    timestamp: Date.now(),
    usage: usage(1, 2, 0, 0),
  });
  const withSummary = reference(parent);
  vi.setSystemTime(start + 3000);
  const child = manager();
  child.appendCompaction(
    "Inherited findings",
    null,
    200,
    { purpose: "initial-inheritance" },
    true,
  );
  reply(child, usage(5, 6, 0, 0));
  reply(helper, usage(7, 8, 0, 0));
  const reader = new ResearchUsageReader();
  const paths = [parent.getSessionFile()!, child.getSessionFile()!];
  expect((await reader.read(paths)).total_tokens).toBe(78);
  expect(await reader.readHistory([], start - 1)).toMatchObject({
    total_tokens: 0,
    incomplete: false,
  });
  expect((await reader.readHistory([initial], start)).total_tokens).toBe(37);
  expect(
    (await reader.readHistory([withHelper], start + 1000)).total_tokens,
  ).toBe(40);
  expect(
    (await reader.readHistory([withSummary], start + 2000)).total_tokens,
  ).toBe(52);
  expect(
    (await new ResearchUsageReader().readHistory([withSummary], start + 2000))
      .total_tokens,
  ).toBe(52);
});

it("keeps same-millisecond and backdated future records outside a published usage prefix", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.now();
  vi.setSystemTime(now);
  const session = manager();
  reply(session);
  const ref = reference(session);
  const reader = new ResearchUsageReader();
  expect(await reader.readHistory([ref], now)).toMatchObject({
    total_tokens: 37,
    incomplete: false,
  });
  reply(session, usage(100, 100, 0, 0));
  vi.setSystemTime(now - 1000);
  session.appendUsage("summary", "faux", "test", usage(10, 10, 0, 0));
  expect((await reader.read([ref.file_path])).total_tokens).toBe(257);
  expect(await reader.readHistory([ref], now)).toMatchObject({
    total_tokens: 37,
    incomplete: false,
  });
  // An event's published prefix remains authoritative if its clock is earlier
  // than the native entry clock, too.
  expect((await reader.readHistory([ref], now - 10000)).total_tokens).toBe(37);
  appendFileSync(ref.file_path, '{"type":"usage"');
  expect(await reader.readHistory([ref], now)).toMatchObject({
    total_tokens: 37,
    incomplete: false,
  });
});

it("marks a missing published usage prefix incomplete without substituting newer records", async () => {
  const session = manager();
  reply(session);
  const ref = { ...reference(session), last_entry_id: "missing" };
  expect(
    await new ResearchUsageReader().readHistory([ref], Date.now()),
  ).toMatchObject({
    total_tokens: 0,
    incomplete: true,
  });
});

it("invalidates a cached published prefix after a same-size edit with restored mtime", async () => {
  const session = manager();
  reply(session);
  const ref = reference(session);
  // Keep mtime exactly representable so restoring it cannot itself invalidate
  // the old mtime-only cache; the in-place edit must be detected through ctime.
  utimesSync(ref.file_path, 1700000000, 1700000000);
  const reader = new ResearchUsageReader();
  expect((await reader.readHistory([ref], Date.now())).total_tokens).toBe(37);
  const before = statSync(ref.file_path);
  const source = readFileSync(ref.file_path, "utf8");
  writeFileSync(ref.file_path, source.replace("Reply", "Other"));
  utimesSync(ref.file_path, before.atime, before.mtime);
  expect(statSync(ref.file_path).mtimeMs).toBe(before.mtimeMs);
  expect(await reader.readHistory([ref], Date.now())).toMatchObject({
    total_tokens: 0,
    incomplete: true,
  });
});

it("extracts accounting records without replacing native message bodies or summaries", () => {
  const session = manager();
  reply(session);
  session.appendCompaction(
    "Preserve this summary",
    null,
    100,
    undefined,
    false,
    usage(1, 2, 3, 4),
  );
  const entries = session.getEntries();
  const original = structuredClone(entries);
  const records = sessionUsageRecords(session.getSessionId(), entries);
  expect(records.map((record) => record.kind)).toEqual([
    "scope",
    "usage",
    "usage",
  ]);
  expect(JSON.stringify(records)).not.toContain("Reply");
  expect(JSON.stringify(records)).not.toContain("Preserve this summary");
  expect(
    records.every(
      (record) =>
        !("message" in record) &&
        !("summary" in record) &&
        !("content" in record),
    ),
  ).toBe(true);
  expect(entries).toEqual(original);
  expect(usageFromRecords(records).usage.total_tokens).toBe(47);
});

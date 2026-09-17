import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initTheme,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type RegisteredCommand,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import host, { ResearchPanel } from "../src/host.js";
import * as client from "../src/client.js";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { ResearchService } from "../src/supervisor/service.js";
import { startServer } from "../src/server/index.js";
import { mergeConfig } from "../src/config/index.js";
import type { Snapshot, Research, Worker } from "../src/protocol/index.js";
vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  command: vi.fn(),
  sessionLog: vi.fn(),
  connectResearch: vi.fn(),
  syncPiDefaults: vi.fn(),
}));
const fixture = {
  research: {
    baseline: baselineFixture("/project"),
    research_id: "research",
    directory: "/tmp",
    task: {
      title: "Research",
      goal: "Improve",
      base_branch: "evo-baseline-aaaaaaa",
      primary: [],
      repo: "/tmp",
    },
    limits: {
      max_workers: null,
      max_proposals: null,
      max_walltime: null,
    },
    status: "running",
    accepted_proposals: 0,
    config: { effective: {}, sources: [] },
  },
  workers: [],
  evaluations: [],
  reviews: [],
  messages: [],
  as_of_seq: 1,
  llm: { active: 0, queued: 0, limit: 4 },
} as unknown as Snapshot;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const connection = {
  research: fixture.research,
  address: "http://127.0.0.1:9999",
  token: "test",
} as client.Connection;
function panel() {
  initTheme("dark", false);
  const terminal = {
    columns: 120,
    rows: 35,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  } as Terminal;
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  vi.mocked(client.sessionLog).mockResolvedValue({
    entries: [],
    total: 0,
    next_before: null,
    path: null,
    system_prompt: null,
  });
  return new ResearchPanel(
    new TuiMainScreen(terminal),
    { fg: (_c: string, t: string) => t } as Theme,
    connection,
    vi.fn(),
  );
}
afterEach(() => vi.resetAllMocks());
describe("independent TUI race regressions", () => {
  it("keeps a new draft typed while the previous message is being sent", async () => {
    const pending = deferred<{ commit_seq: number }>();
    vi.mocked(client.command).mockReturnValue(pending.promise);
    const p = panel();
    try {
      await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
      p.handleInput("\x1bOQ");
      p.editor.setText("First message");
      p.handleInput("\r");
      await vi.waitFor(() => expect(client.command).toHaveBeenCalledOnce());
      p.editor.setText("Second message draft");
      pending.resolve({ commit_seq: 2 });
      await new Promise((r) => setTimeout(r, 10));
      expect(p.editor.getText()).toBe("Second message draft");
    } finally {
      p.dispose();
    }
  });
  it("restores an unsent message after an HTTP failure", async () => {
    vi.mocked(client.command).mockRejectedValue(new Error("Connection lost"));
    const p = panel();
    try {
      p.handleInput("\x1bOQ");
      p.editor.setText("Do not lose this instruction");
      p.handleInput("\r");
      await vi.waitFor(() =>
        expect(p.render(120).join("\n")).toContain("Connection lost"),
      );
      expect(p.editor.getText()).toBe("Do not lose this instruction");
    } finally {
      p.dispose();
    }
  });
  it("rejects Worker IDs in the Pi compact command", async () => {
    vi.mocked(client.connectResearch).mockResolvedValue(connection);
    vi.mocked(client.snapshot).mockResolvedValue(fixture);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      on: vi.fn(),
      registerCommand: (_name: string, c: typeof registered) => {
        registered = c;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/tmp",
      ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionCommandContext;
    try {
      await registered.handler("attach research", ctx);
      vi.mocked(client.command).mockClear();
      await registered.handler("compact worker-id", ctx);
      expect(client.command).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Worker compaction is automatic"),
        "error",
      );
      await registered.handler("compact", ctx);
      expect(client.command).toHaveBeenCalledWith(connection, "compact", {
        target: "researcher",
      });
    } finally {
      await registered.handler("detach", ctx);
    }
  });
  it("does not resurrect a detached widget when an old snapshot request completes", async () => {
    const pending = deferred<Snapshot>();
    vi.mocked(client.snapshot).mockReturnValue(pending.promise);
    vi.mocked(client.connectResearch).mockResolvedValue(connection);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      on: vi.fn(),
      registerCommand: (_name: string, c: typeof registered) => {
        registered = c;
      },
    } as unknown as ExtensionAPI);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() };
    const ctx = { cwd: "/tmp", ui } as unknown as ExtensionCommandContext;
    const attaching = registered.handler("attach research", ctx);
    await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
    await registered.handler("detach", ctx);
    pending.resolve(fixture);
    await attaching;
    expect(ui.setWidget).toHaveBeenLastCalledWith("evoresearch", undefined);
    expect(ui.setStatus).toHaveBeenLastCalledWith("evoresearch", undefined);
  });
});
it("serves a committed diff without executing Git text-conversion programs", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-audit-diff-"));
  const store = new Store(join(root, "state.db"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    git("init", "--quiet");
    git("config", "user.name", "Audit");
    git("config", "user.email", "audit@example.invalid");
    writeFileSync(join(root, ".gitattributes"), "*.txt diff=audit\n");
    writeFileSync(join(root, "code.txt"), "before\n");
    git("add", ".gitattributes", "code.txt");
    git("commit", "-qm", "seed");
    const parent = git("rev-parse", "HEAD");
    writeFileSync(join(root, "code.txt"), "after\n");
    git("add", "code.txt");
    git("commit", "-qm", "candidate");
    const commit = git("rev-parse", "HEAD");
    const converter = join(root, "converter.sh");
    writeFileSync(
      converter,
      '#!/bin/sh\ntouch "' + join(root, "converter-ran") + '"\ncat "$1"\n',
      { mode: 0o755 },
    );
    git("config", "diff.audit.textconv", converter);
    const research = {
      ...fixture.research,
      baseline: baselineFixture(root, parent),
      task: {
        ...fixture.research.task,
        repo: root,
        base_branch: "evo-baseline-" + parent.slice(0, 7),
      },
      directory: root,
      config: mergeConfig(),
      created_at: 1,
      state_seq: 0,
      accepted_proposals: 0,
      researcher_epoch: 1,
      researcher_session: null,
      researcher_status: "idle",
      pause_reason: null,
      address: null,
      instance_id: "audit",
      owner_pid: null,
      owner_start: null,
      last_error: null,
    } as Research;
    store.createResearch(research);
    store.mutate(research.research_id, "worker", (m) =>
      store.saveWorker(m, {
        worker_id: "worker",
        research_id: research.research_id,
        parent_worker_id: null,
        parent_commit: parent,
        status: "reviewing",
        candidate_commit: commit,
        final_commit: null,
        created_at: 1,
        completed_at: null,

        completed_seq: null,
      } as Worker),
    );
    server = await startServer(
      store,
      new ResearchService(store, research.research_id),
    );
    const token = store.issueToken(research.research_id, "admin");
    const response = await fetch(
      server.address + "/api/artifact?worker=worker&kind=diff",
      { headers: { Authorization: "Bearer " + token } },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).text).toContain("+after");
    expect(existsSync(join(root, "converter-ran"))).toBe(false);
  } finally {
    await server?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it("follows worker-detail pagination at its original sequence while new reviews arrive", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-audit-pages-")),
    store = new Store(join(root, "state.db"));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const research = {
      ...fixture.research,
      directory: root,
      config: mergeConfig(),
      created_at: 1,
      state_seq: 0,
      accepted_proposals: 0,
      researcher_epoch: 1,
      researcher_session: null,
      researcher_status: "idle",
      pause_reason: null,
      address: null,
      instance_id: "audit",
      owner_pid: null,
      owner_start: null,
      last_error: null,
    } as Research;
    store.createResearch(research);
    store.mutate(research.research_id, "worker", (m) =>
      store.saveWorker(m, {
        worker_id: "worker",
        research_id: research.research_id,
        parent_worker_id: null,
        status: "reviewing",
        created_at: 1,
        completed_at: null,

        completed_seq: null,
      } as Worker),
    );
    const add = (i: number) =>
      store.mutate(research.research_id, "review", (m) =>
        store.saveReview(m, {
          review_id: "review-" + i,
          research_id: research.research_id,
          worker_id: "worker",
          candidate_commit: "a".repeat(40),
          code_hash: "code",
          verdict: "repair_required",
          feedback: "Repair " + i,
          session: null,
          created_at: i,
        }),
      );
    for (let i = 0; i < 35; i++) add(i);
    server = await startServer(
      store,
      new ResearchService(store, research.research_id),
    );
    const headers = {
        Authorization:
          "Bearer " + store.issueToken(research.research_id, "admin"),
      },
      url = server.address + "/api/workers/worker";
    const first = await (await fetch(url, { headers })).json();
    expect(first.items).toHaveLength(30);
    expect(first).not.toHaveProperty("reviews");
    expect(
      first.items.every((item: { kind: string }) => item.kind === "review"),
    ).toBe(true);
    expect(first.next_cursor).toBeTruthy();
    add(35);
    const next = await (
      await fetch(url + "?cursor=" + encodeURIComponent(first.next_cursor), {
        headers,
      })
    ).json();
    expect(next.as_of_seq).toBe(first.as_of_seq);
    expect(next.total).toBe(35);
    expect(
      next.items.map(
        (item: { record: { review_id: string } }) => item.record.review_id,
      ),
    ).toEqual([
      "review-30",
      "review-31",
      "review-32",
      "review-33",
      "review-34",
    ]);
    expect(next.next_cursor).toBeNull();
  } finally {
    await server?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("publishes the current Pi model on attach and /model, and stops following after detach", async () => {
  const events = new Map<string, (event: any, ctx: any) => unknown>();
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    on: (name: string, handler: (event: any, ctx: any) => unknown) =>
      events.set(name, handler),
    getThinkingLevel: () => "high",
    registerCommand: (_name: string, value: typeof registered) => {
      registered = value;
    },
  } as unknown as ExtensionAPI);
  vi.mocked(client.connectResearch).mockResolvedValue(connection);
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  const ctx = {
    cwd: "/tmp",
    model: { provider: "configured", id: "a" },
    ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
  try {
    await registered.handler("attach research", ctx);
    expect(client.syncPiDefaults).toHaveBeenLastCalledWith(connection, {
      model: "configured/a",
      thinking: "high",
    });
    await events.get("model_select")!(
      { model: { provider: "configured", id: "b" }, source: "set" },
      ctx,
    );
    expect(client.syncPiDefaults).toHaveBeenLastCalledWith(connection, {
      model: "configured/b",
      thinking: "high",
    });
    await events.get("thinking_level_select")!(
      { level: "off" },
      { ...ctx, model: { provider: "configured", id: "b" } },
    );
    expect(client.syncPiDefaults).toHaveBeenLastCalledWith(connection, {
      model: "configured/b",
      thinking: "off",
    });
    await registered.handler("detach", ctx);
    const calls = vi.mocked(client.syncPiDefaults).mock.calls.length;
    await events.get("model_select")!(
      { model: { provider: "configured", id: "c" } },
      ctx,
    );
    expect(client.syncPiDefaults).toHaveBeenCalledTimes(calls);
  } finally {
    await registered.handler("detach", ctx);
  }
});

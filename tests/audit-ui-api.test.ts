import { projectResearches } from "../src/server/history-viewer.js";
import { resolve } from "node:path";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("../src/server/history-viewer.js", async (original) => ({
  ...(await original<typeof import("../src/server/history-viewer.js")>()),
  projectResearches: vi.fn(),
}));
vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  command: vi.fn(),
  sessionLog: vi.fn(),
  attachResearch: vi.fn(),
  stopResearch: vi.fn(),
  loadResearch: vi.fn(),
  startResearch: vi.fn(),
  checkTask: vi.fn(async () => ({ project: [] })),
}));
const fixture = {
  task: {
    title: "Research",

    base_branch: "evo-baseline-aaaaaaa",
    primary: [],
    repo: "/tmp",
  },
  research: {
    baseline: baselineFixture("/project"),
    research_id: "research",
    directory: "/tmp",
    ...researchFixtureDocuments({
      title: "Research",

      base_branch: "evo-baseline-aaaaaaa",
      primary: [],
      repo: "/tmp",
    }),
    limits: {
      max_concurrent_workers: null,
      max_proposals: null,
      max_walltime: null,
    },
    status: "running",
    worker_launches: 0,
    config: mergeConfig({ dashboard_port: 0 }),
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
beforeEach(() => {
  vi.mocked(client.attachResearch).mockResolvedValue(connection);
  vi.mocked(client.stopResearch).mockResolvedValue({
    ...connection,
    readOnly: true,
  });
});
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
    model: null,
    display: null,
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
afterEach(() => {
  vi.resetAllMocks();
  const selection = (globalThis as any)[
    Symbol.for("pi-evoresearch:selected-research")
  ];
  if (selection) selection.connection = null;
});
describe("independent TUI race regressions", () => {
  it("keeps a new draft typed while the previous message is being sent", async () => {
    const pending = deferred<{ commit_seq: number }>();
    vi.mocked(client.command).mockReturnValue(pending.promise);
    const p = panel();
    try {
      await vi.waitFor(() => expect(client.snapshot).toHaveBeenCalled());
      p.handleInput("\r"); // Open Researcher from Agents.
      p.handleInput("\x0e");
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
      p.handleInput("\r"); // Open Researcher from Agents.
      p.handleInput("\x0e");
      p.editor.setText("Do not lose this instruction");
      p.handleInput("\r");
      await vi.waitFor(() =>
        expect(p.render(120).join("\n")).toContain("Connection lost"),
      );
      expect(p.editor.getText()).toBe("Do not lose this instruction");
      await p.refresh();
      expect(p.render(120).join("\n")).toContain("Connection lost");
    } finally {
      p.dispose();
    }
  });
  it("rejects Worker IDs in the Pi compact command", async () => {
    vi.mocked(client.loadResearch).mockResolvedValue(connection);
    vi.mocked(client.startResearch).mockResolvedValue(connection);
    vi.mocked(client.snapshot).mockResolvedValue(fixture);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      registerTool() {},
      on: vi.fn(),
      getThinkingLevel: () => "low",
      registerCommand: (_name: string, c: typeof registered) => {
        registered = c;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/tmp",
      ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionCommandContext;
    try {
      await registered.handler("start", ctx);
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
      await registered.handler("stop", ctx);
    }
  });
  it("does not install a host widget or poll snapshots after research commands", async () => {
    vi.mocked(client.startResearch).mockResolvedValue(connection);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      registerTool() {},
      on: vi.fn(),
      getThinkingLevel: () => "low",
      registerCommand: (_name: string, c: typeof registered) => {
        registered = c;
      },
    } as unknown as ExtensionAPI);
    const ui = { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() };
    const ctx = { cwd: "/tmp", ui } as unknown as ExtensionCommandContext;
    vi.mocked(client.snapshot).mockClear();
    await registered.handler("start", ctx);
    await registered.handler("pause", ctx);
    await registered.handler("stop", ctx);
    expect(ui.setWidget).toHaveBeenCalled();
    expect(
      ui.setWidget.mock.calls.every(([, value]) => value === undefined),
    ).toBe(true);
    expect(
      ui.setStatus.mock.calls.every(([, value]) => value === undefined),
    ).toBe(true);
    expect(client.snapshot).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error");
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
      ...researchFixtureDocuments({
        ...fixture.task,
        repo: root,
        base_branch: "evo-baseline-" + parent.slice(0, 7),
      }),
      directory: root,
      config: mergeConfig({ dashboard_port: 0 }),
      created_at: 1,
      state_version: 0,
      worker_launches: 0,
      researcher_refresh_count: 1,
      researcher_session: null,
      researcher_status: "idle",
      pause_reason: null,
      api_address: null,
      instance_id: "audit",
      process_id: null,
      process_start_identity: null,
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
        finished_at: null,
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
it("returns file-based current detail while keeping review history in the database", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-audit-pages-")),
    store = new Store(join(root, "state.db"));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const research = {
      ...fixture.research,
      directory: root,
      config: mergeConfig({ dashboard_port: 0 }),
      created_at: 1,
      state_version: 0,
      worker_launches: 0,
      researcher_refresh_count: 1,
      researcher_session: null,
      researcher_status: "idle",
      pause_reason: null,
      api_address: null,
      instance_id: "audit",
      process_id: null,
      process_start_identity: null,
      last_error: null,
    } as Research;
    store.createResearch(research);
    store.mutate(research.research_id, "worker", (m) =>
      store.saveWorker(m, {
        worker_id: "worker",
        research_id: research.research_id,
        parent_worker_id: null,
        parent_commit: research.baseline.commit,
        status: "reviewing",
        description: "Explore the assigned research direction",
        assignment: {
          file_path: resolve(resolve(root, "evo-worker"), "assignment.md"),
          content: "# Review fixture",
        },
        worktree_path: root,
        branch: "evo-worker",
        experiment_path: resolve(root, "evo-worker"),
        created_at: 1,
        finished_at: null,

        final_commit: null,
        candidate_commit: null,
        report: null,
        result: null,
        session: null,
        researcher_session_snapshot: null,
        runner_token: "private",
        last_error: null,
      }),
    );
    const add = (i: number) =>
      store.mutate(research.research_id, "review", (m) =>
        store.saveReview(m, {
          status: "completed",
          finished_at: Date.now(),
          last_error: null,
          review_id: "review-" + i,
          run_boundary: 0,
          reviewer_id: "reviewer-test",
          decision: "approved" as const,
          research_id: research.research_id,
          worker_id: "worker",
          candidate_commit: "a".repeat(40),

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
    const response = await fetch(url, { headers });
    expect(response.status).toBe(200);
    const first = await response.json();
    expect(first.assignment).toBe(resolve(root, "evo-worker", "assignment.md"));
    expect(first).not.toHaveProperty("reviews");
    expect(first).not.toHaveProperty("runs");
    expect(first).not.toHaveProperty("next_cursor");
    expect(JSON.stringify(first)).not.toContain("# Review fixture");
    add(35);
    expect(store.reviews(research.research_id, "worker")).toHaveLength(36);
    expect((await fetch(url + "?cursor=old", { headers })).status).toBe(400);
    expect((await fetch(url + "?as_of=1", { headers })).status).toBe(400);
  } finally {
    await server?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects another attached client's input as soon as stop is accepted", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-audit-stop-admission-"));
  const store = new Store(join(root, "state.db"));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const research = {
      ...fixture.research,
      directory: root,
      created_at: 1,
      state_version: 0,
      researcher_status: "ready",
      researcher_refresh_count: 0,
      researcher_session: null,
      pause_reason: null,
      api_address: null,
      instance_id: "stop-admission",
      process_id: process.pid,
      process_start_identity: null,
      last_error: null,
    } as Research;
    store.createResearch(research);
    const stopped = vi.fn();
    server = await startServer(
      store,
      new ResearchService(store, research.research_id),
      {
        onStop: stopped,
      },
    );
    const first = store.issueToken(research.research_id, "admin");
    const second = store.issueToken(research.research_id, "admin");
    const post = (token: string, command: string, args = {}) =>
      fetch(server!.address + "/api/commands", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ request_id: command, command, ...args }),
      });
    expect((await post(first, "stop")).status).toBe(200);
    expect(stopped).toHaveBeenCalledOnce();
    // Final session writes have not changed the persisted Researcher status yet.
    expect(store.getResearch(research.research_id).researcher_status).toBe(
      "ready",
    );
    expect(
      (await post(second, "message", { text: "Do more work", mode: "queue" }))
        .status,
    ).toBe(403);
    expect((await post(second, "pause")).status).toBe(403);
    expect(store.messages(research.research_id)).toHaveLength(0);
    expect(
      await (await fetch(server.address + "/api/meta")).json(),
    ).toMatchObject({ read_only: true });
  } finally {
    await server?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not change a background research's frozen defaults on attach or model selection", async () => {
  const events = new Map<string, (event: any, ctx: any) => unknown>();
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: (name: string, handler: (event: any, ctx: any) => unknown) =>
      events.set(name, handler),
    getThinkingLevel: () => "high",
    registerCommand: (_name: string, value: typeof registered) => {
      registered = value;
    },
  } as unknown as ExtensionAPI);
  vi.mocked(client.loadResearch).mockResolvedValue(connection);
  vi.mocked(client.startResearch).mockResolvedValue(connection);
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  const ctx = {
    cwd: "/tmp",
    model: { provider: "configured", id: "a" },
    ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
  try {
    await registered.handler("start", ctx);
    expect(client.startResearch).toHaveBeenLastCalledWith("/tmp/research.md", {
      model: "configured/a",
      thinkingLevel: "high",
    });
    vi.mocked(client.checkTask).mockResolvedValue({
      project: [{ research: fixture.research, owner: "alive", unclean: false }],
    } as Awaited<ReturnType<typeof client.checkTask>>);
    await registered.handler("start", {
      ...ctx,
      model: { provider: "configured", id: "b" },
    } as ExtensionCommandContext);
    expect(client.startResearch).toHaveBeenCalledOnce();
    expect(client.loadResearch).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("already has a running research"),
      "error",
    );
    expect(events.has("model_select")).toBe(false);
    expect(events.has("thinking_level_select")).toBe(false);
  } finally {
    await registered.handler("stop", ctx);
  }
});

it.each(["new", "load", "cancel"])(
  "reconciles before presenting the start choice (%s)",
  async (choice) => {
    vi.mocked(client.checkTask).mockResolvedValue({
      path: "/tmp/research.md",
      project: [
        {
          research: {
            ...fixture.research,
            instance_id: "old",
            research_instructions: {
              ...fixture.research.research_instructions,
              file_path: "/tmp/research.md",
            },
          },
          owner: "stopped",
          unclean: true,
        },
      ],
    } as Awaited<ReturnType<typeof client.checkTask>>);
    vi.mocked(client.startResearch).mockResolvedValue(connection);
    vi.mocked(client.loadResearch).mockResolvedValue(connection);
    vi.mocked(client.snapshot).mockResolvedValue(fixture);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      registerTool() {},
      on: vi.fn(),
      getThinkingLevel: () => "low",
      registerCommand: (_name: string, c: typeof registered) => {
        registered = c;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/tmp",
      hasUI: true,
      ui: {
        setWidget: vi.fn(),
        setStatus: vi.fn(),
        notify: vi.fn(),
        custom: vi.fn(async () => {}),
        select: vi.fn(async (_title: string, choices: string[]) =>
          choice === "cancel" ? undefined : choices[choice === "new" ? 0 : 1],
        ),
      },
    } as unknown as ExtensionCommandContext;
    try {
      await registered.handler("start", ctx);
      expect(ctx.ui.custom).toHaveBeenCalledTimes(choice === "cancel" ? 0 : 1);
      expect(client.checkTask).toHaveBeenCalledOnce();
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("previous exit was incomplete"),
        "warning",
      );
      expect(client.startResearch).toHaveBeenCalledTimes(
        choice === "new" ? 1 : 0,
      );
      expect(client.loadResearch).toHaveBeenCalledTimes(
        choice === "load" ? 1 : 0,
      );
      if (choice === "load")
        expect(client.loadResearch).toHaveBeenCalledWith(
          fixture.research.research_id,
        );
    } finally {
      await registered.handler("stop", ctx);
    }
  },
);

it("runs check maintenance only for check/start and reports interrupted research without starting agents", async () => {
  vi.mocked(client.checkTask).mockResolvedValue({
    project: [{ research: fixture.research, owner: "stopped", unclean: true }],
  } as Awaited<ReturnType<typeof client.checkTask>>);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, c: typeof registered) => {
      registered = c;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("help", ctx);
  await registered.handler("stop", ctx);
  expect(client.checkTask).not.toHaveBeenCalled();
  await registered.handler("check research.md", ctx);
  expect(client.checkTask).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("takes no arguments"),
    "error",
  );
  await registered.handler("check", ctx);
  expect(client.checkTask).toHaveBeenCalledWith("/tmp/research.md");
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("previous exit was incomplete"),
    "warning",
  );
  expect(client.startResearch).not.toHaveBeenCalled();
  expect(client.loadResearch).not.toHaveBeenCalled();
});

it("keeps the started research selected across reload, then selects its read-only history after stop", async () => {
  vi.mocked(client.startResearch).mockResolvedValue(connection);
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  const events = new Map<string, (event: any) => Promise<void>>();
  const pi = {
    registerTool() {},
    on: (name: string, handler: (event: any) => Promise<void>) =>
      events.set(name, handler),
    getThinkingLevel: () => "low",
    registerCommand: (_name: string, c: typeof registered) => {
      registered = c;
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  host(pi);
  await registered.handler("start", ctx);
  await events.get("session_shutdown")!({ reason: "reload" });
  host(pi);
  await registered.handler("stop", ctx);
  expect(client.stopResearch).toHaveBeenCalledWith(connection);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("Research stopped;"),
    "info",
  );
  expect(client.loadResearch).not.toHaveBeenCalled();
  await registered.handler("pause", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("This saved research is read only"),
    "error",
  );
});

it("exposes configuration as read-only and rejects reload without dispatching an agent message", async () => {
  vi.mocked(client.startResearch).mockResolvedValue(connection);
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    getThinkingLevel: () => "low",
    registerCommand: (_name: string, c: typeof registered) => {
      registered = c;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  try {
    await registered.handler("start", ctx);
    await registered.handler("config reload", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("configuration is fixed at start"),
      "error",
    );
    expect(client.command).not.toHaveBeenCalled();
    await registered.handler("config", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      JSON.stringify(fixture.research.config, null, 2),
      "info",
    );
    expect(registered.getArgumentCompletions?.("det")).toEqual([
      expect.objectContaining({ value: "detach" }),
    ]);
  } finally {
    await registered.handler("stop", ctx);
  }
});

it.each(["view", "dashboard"])(
  "requires attach before %s and never opens a picker implicitly",
  async (action) => {
    const older = { ...fixture.research, research_id: "older", created_at: 1 };
    vi.mocked(projectResearches).mockResolvedValue([fixture.research, older]);
    vi.mocked(client.snapshot).mockResolvedValue(fixture);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    const exec = vi.fn(async () => ({ code: 0 }));
    host({
      registerTool() {},
      on: vi.fn(),
      exec,
      registerCommand: (_name: string, command: typeof registered) => {
        registered = command;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: "/project",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: vi.fn(),
        setStatus: vi.fn(),
        custom: vi.fn(),
        select: vi.fn(async (_title: string, options: string[]) => options[1]),
      },
    } as unknown as ExtensionCommandContext;
    await registered.handler(action, ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("No research attached"),
      "error",
    );
    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(projectResearches).not.toHaveBeenCalled();
    expect(client.attachResearch).not.toHaveBeenCalled();
    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();

    await registered.handler("attach", ctx);
    expect(projectResearches).toHaveBeenCalledWith(
      client.statePath(),
      "/project",
    );
    expect(client.attachResearch).toHaveBeenCalledWith("older");
    expect(client.startResearch).not.toHaveBeenCalled();
    expect(client.loadResearch).not.toHaveBeenCalled();
    await registered.handler(action, ctx);
    if (action === "view") expect(ctx.ui.custom).toHaveBeenCalled();
    // Attaching to a running background Supervisor allows management from any Pi.
    await registered.handler("pause", ctx);
    expect(client.command).toHaveBeenCalledWith(connection, "pause");
  },
);

it("cancels the research picker without opening a viewer", async () => {
  vi.mocked(projectResearches).mockResolvedValue([
    fixture.research,
    { ...fixture.research, research_id: "other" },
  ]);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/project",
    hasUI: true,
    ui: { notify: vi.fn(), select: vi.fn(async () => undefined) },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach", ctx);
  expect(client.attachResearch).not.toHaveBeenCalled();
  expect(ctx.ui.notify).not.toHaveBeenCalled();
});

it("always offers the attach picker, including a project with one research", async () => {
  vi.mocked(projectResearches).mockResolvedValue([fixture.research]);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/project",
    hasUI: true,
    ui: {
      notify: vi.fn(),
      setWidget: vi.fn(),
      setStatus: vi.fn(),
      select: vi.fn(async (_title: string, choices: string[]) => choices[0]),
    },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach", ctx);
  expect(ctx.ui.select).toHaveBeenCalledOnce();
  expect(client.attachResearch).toHaveBeenCalledWith(
    fixture.research.research_id,
  );
});

it("attaches by explicit id without a picker and retains the selection after an attach error", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  const exec = vi.fn(async () => ({ code: 1 }));
  host({
    registerTool() {},
    on: vi.fn(),
    exec,
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/unrelated-project",
    hasUI: false,
    ui: {
      notify: vi.fn(),
      setWidget: vi.fn(),
      setStatus: vi.fn(),
      select: vi.fn(),
    },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("requires interactive Pi"),
    "error",
  );
  await registered.handler("attach research", ctx);
  expect(client.attachResearch).toHaveBeenCalledWith("research");
  expect(projectResearches).not.toHaveBeenCalled();
  expect(ctx.ui.select).not.toHaveBeenCalled();
  vi.mocked(client.attachResearch).mockRejectedValueOnce(
    new Error("Unknown research"),
  );
  await registered.handler("attach missing", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith("Unknown research", "error");
  await registered.handler("dashboard", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    client.dashboardUrl(connection),
    "info",
  );
  await registered.handler("attach research extra", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    "Use /evoresearch attach [research_id].",
    "error",
  );
});

it("resumes an explicitly attached research using its task file when Pi is in another directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-attached-resume-"));
  const submit = vi
    .spyOn(client, "resumeResearch")
    .mockResolvedValue({ commit_seq: 2 });
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    const documents = researchFixtureDocuments({
      repo: root,
      limits: {
        max_concurrent_workers: null,
        max_proposals: null,
        max_walltime: null,
        max_parallel_evaluations: null,
        evaluation_timeout_seconds: null,
      },
    });
    writeFileSync(
      documents.research_instructions.file_path,
      documents.research_instructions.content,
    );
    writeFileSync(
      documents.research_specification.file_path,
      documents.research_specification.content,
    );
    const research = {
      ...fixture.research,
      ...documents,
      baseline: baselineFixture(root),
      limits: {
        ...fixture.research.limits,
        max_parallel_evaluations: null,
        evaluation_timeout_seconds: null,
      },
    };
    const attached = { ...connection, research };
    vi.mocked(client.attachResearch).mockResolvedValue(attached);
    vi.mocked(client.snapshot).mockResolvedValue({ ...fixture, research });
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      registerTool() {},
      on: vi.fn(),
      registerCommand: (_name: string, command: typeof registered) => {
        registered = command;
      },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: join(root, "unrelated-directory"),
      hasUI: false,
      ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
    } as unknown as ExtensionCommandContext;
    await registered.handler("attach research", ctx);
    await registered.handler("resume", ctx);
    expect(submit).toHaveBeenCalledWith(attached, undefined);
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error");
  } finally {
    submit.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

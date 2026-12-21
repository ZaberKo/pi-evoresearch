import * as localHttp from "../../src/local-http.js";
import { Response } from "undici";
import { mergeConfig } from "../../src/config/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import {
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type KeybindingsManager,
  type RegisteredCommand,
  type SessionStartEvent,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  TuiMainScreen,
  CombinedAutocompleteProvider,
  KeybindingsManager as TuiKeybindingsManager,
  TUI_KEYBINDINGS,
  Text,
  visibleWidth,
  type Terminal,
} from "@earendil-works/pi-tui";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import host, { parseArguments, ResearchPanel } from "../../src/host.js";
import { ConversationView } from "../../src/ui/conversation.js";
import type { Connection } from "../../src/client.js";
import type { Snapshot } from "../../src/protocol/index.js";
import * as viewers from "../../src/server/history-viewer.js";
import * as dashboards from "../../src/server/dashboard.js";
import * as client from "../../src/client.js";
import { processIdentity } from "../../src/process/identity.js";
import { Store } from "../../src/store/index.js";
import { researchFixture, workerFixture } from "../support/research.js";
beforeEach(() => {
  vi.spyOn(client, "releaseResearchAttachment").mockResolvedValue();
  vi.spyOn(client, "revokeConnectionToken").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});
function terminal(): Terminal {
  return {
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
    setProgramStatus() {},
  };
}
const fixture = {
  task: {
    title: "A research",

    base_branch: "evo-baseline-aaaaaaa",
    primary: [],
    repo: "/tmp",
  },
  research: {
    baseline: baselineFixture("/tmp"),
    research_id: "research",
    ...researchFixtureDocuments({
      title: "A research",

      base_branch: "evo-baseline-aaaaaaa",
      primary: [],
      repo: "/tmp",
    }),
    directory: "/tmp",
    created_at: 0,
    limits: {
      max_concurrent_workers: null,
      max_proposals: null,
      max_walltime: null,
    },
    status: "running",
    researcher_status: "idle",
    worker_launches: 0,
    config: mergeConfig(),
  },
  workers: [],
  evaluations: [],
  reviews: [],
  messages: [],
  as_of_seq: 1,
  timing: { recorded_at: 0, stopped_at: null, stop_time_estimated: false },
  llm: { active: 1, queued: 2, limit: 4 },
} as unknown as Snapshot;
describe("Pi host integration", () => {
  it("recovers interrupted research across projects on Pi startup and reports each result once", async () => {
    const root = mkdtempSync(join(tmpdir(), "evo-startup-recovery-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
    const store = new Store(client.statePath());
    try {
      const runningIdentity = await processIdentity(process.pid);
      const ids = {
        blocked: "aaaaaaaaaaaa",
        first: "bbbbbbbbbbbb",
        second: "cccccccccccc",
        live: "dddddddddddd",
      };
      for (const [project, id] of Object.entries(ids)) {
        const research = researchFixture(join(root, project), id);
        research.supervisor_instance_id = "previous-supervisor";
        research.supervisor_pid = project === "live" ? process.pid : 999999999;
        research.supervisor_start_identity =
          project === "live" ? runningIdentity : "gone";
        if (project === "live") research.status = "paused";
        store.createResearch(research);
        store.mutate(id, "worker_started", (m) =>
          store.saveWorker(m, {
            ...workerFixture(research, id + "-worker"),
            status: "running",
          }),
        );
      }
      store.db.exec(`CREATE TRIGGER block_recovery BEFORE INSERT ON events
        WHEN NEW.research_id = '${ids.blocked}' AND NEW.type = 'supervisor_closed'
        BEGIN SELECT RAISE(ABORT, 'Test failure writing recovery'); END`);
      const starts: ((
        event: SessionStartEvent,
        ctx: ExtensionContext,
      ) => void | Promise<void>)[] = [];
      host({
        registerTool() {},
        registerCommand() {},
        on(name: string, handler: (typeof starts)[number]) {
          if (name === "session_start") starts.push(handler);
        },
      } as unknown as ExtensionAPI);
      const notify = vi.fn();
      const cwd = join(root, "unrelated");
      const sessionManager = SessionManager.inMemory(cwd);
      const start = async (reason: SessionStartEvent["reason"]) => {
        for (const handler of starts) {
          await handler({ type: "session_start", reason }, {
            cwd,
            mode: "tui",
            hasUI: true,
            sessionManager,
            ui: { notify },
          } as unknown as ExtensionContext);
        }
      };

      await start("reload");
      expect(store.getResearch(ids.first).status).toBe("running");
      expect(notify).not.toHaveBeenCalled();

      await start("startup");
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        [
          `EvoResearch could not recover research ${ids.blocked} (${join(root, "blocked")}): Test failure writing recovery`,
          `EvoResearch recovered interrupted research ${ids.first} (${join(root, "first")}).`,
          `EvoResearch recovered interrupted research ${ids.second} (${join(root, "second")}).`,
        ].join("\n"),
        "warning",
      );
      expect(store.getResearch(ids.blocked).status).toBe("running");
      for (const id of [ids.first, ids.second]) {
        expect(store.getResearch(id)).toMatchObject({
          status: "stopped",
          supervisor_pid: null,
        });
        expect(store.workers(id)[0]?.status).toBe("interrupted");
      }
      expect(store.getResearch(ids.live).status).toBe("paused");
      expect(store.workers(ids.live)[0]?.status).toBe("running");

      store.db.exec("DROP TRIGGER block_recovery");
      notify.mockClear();
      await start("startup");
      await start("startup");
      expect(notify).toHaveBeenCalledExactlyOnceWith(
        `EvoResearch recovered interrupted research ${ids.blocked} (${join(root, "blocked")}).`,
        "warning",
      );
    } finally {
      store.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "detaches locally, preserves stop's read-only attachment and clears reload selection (stopped=%s)",
    async (stopped) => {
      const live: Connection = {
        research: fixture.research,
        address: "http://127.0.0.1:9876",
        token: "test",
      };
      const saved: Connection = { ...live, readOnly: true };
      vi.spyOn(client, "attachResearch").mockResolvedValue(live);
      const stop = vi.spyOn(client, "stopResearch").mockResolvedValue(saved);
      const close = vi.spyOn(viewers, "closeHistoryViewer").mockResolvedValue();
      const send = vi.spyOn(client, "command");
      const ctx = {
        cwd: "/tmp",
        hasUI: true,
        ui: {
          notify: vi.fn(),
          setWidget: vi.fn(),
          setStatus: vi.fn(),
          custom: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as ExtensionCommandContext;
      const register = () => {
        let command!: Omit<RegisteredCommand, "name" | "sourceInfo">;
        host({
          registerTool() {},
          on() {},
          registerCommand(_name: string, value: typeof command) {
            command = value;
          },
        } as unknown as ExtensionAPI);
        return command;
      };
      let registered = register();
      await registered.handler("detach", ctx);
      await registered.handler("attach abcdefghijkl", ctx);
      if (stopped) {
        await registered.handler("stop", ctx);
        expect(stop).toHaveBeenCalledWith(live);
        await registered.handler("view", ctx);
        expect(ctx.ui.custom).toHaveBeenCalledOnce();
        await registered.handler("pause", ctx);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          expect.stringContaining("read only"),
          "error",
        );
      }
      await registered.handler("detach unexpected", ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("takes no arguments"),
        "error",
      );
      expect(close).not.toHaveBeenCalled();
      await registered.handler("detach", ctx);
      expect(stop).toHaveBeenCalledTimes(stopped ? 1 : 0);
      expect(send).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(stopped ? 1 : 0);
      if (stopped)
        expect(close).toHaveBeenCalledWith(
          client.statePath(),
          live.research.research_id,
        );
      registered = register(); // A plugin reload must not restore the attachment.
      for (const action of ["view", "dashboard"]) {
        await registered.handler(action, ctx);
        expect(ctx.ui.notify).toHaveBeenLastCalledWith(
          expect.stringContaining("No research attached"),
          "error",
        );
      }
      await registered.handler("detach", ctx);
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        "No research attached.",
        "info",
      );
      expect(registered.getArgumentCompletions!("det")).toMatchObject([
        { value: "detach" },
      ]);
    },
  );
  it("shows exact primary and auxiliary values in a narrow population view and opens Reviewer context", async () => {
    const reviewerPath =
      "/home/test/.pi/agent/sessions/--example-experiment-in-a-long-worktree--/review.jsonl";
    initTheme("dark", false);
    const data = {
      ...fixture,
      task: {
        ...fixture.task,
        primary: [{ key: "loss", direction: "min", description: "" }],
        auxiliary: [
          { key: "energy", description: "" },
          { key: "notes", description: "" },
        ],
      },
      research: {
        ...fixture.research,
        ...researchFixtureDocuments({
          ...fixture.task,
          primary: [{ key: "loss", direction: "min", description: "" }],
          auxiliary: [
            { key: "energy", description: "" },
            { key: "notes", description: "" },
          ],
        }),
      },
      workers: [
        {
          worker_id: "worker",
          parent_worker_id: null,
          status: "completed",
          created_at: 1,
          description: "Explore the assigned research direction",
          assignment: {
            file_path: resolve(
              resolve("/tmp/worktree", "evo-worker"),
              "assignment.md",
            ),
            content: "Change code",
          },
          worktree_path: "/tmp/worktree",
          branch: "evo-worker",
          result: {
            ...{
              primary: { loss: 0.123456789123 },
              auxiliary: { energy: 0, notes: "Missing sample" },
            },
            selected_runs: [1],
          },
        },
      ],
      reviews: [
        {
          status: "completed",
          review_id: "earlier-review",
          reviewer_id: "reviewer-test",
          decision: "changes_requested" as const,
          worker_id: "worker",
        },
        {
          status: "completed",
          finished_at: Date.now(),
          last_error: null,
          review_id: "review",
          reviewer_id: "reviewer-test",
          decision: "changes_requested" as const,
          worker_id: "worker",
          feedback: "Checked implementation",
        },
      ],
    };
    vi.spyOn(localHttp, "fetchLocal").mockImplementation(
      async (url: string) => {
        if (url.includes("session-log"))
          return Response.json({
            entries: [
              {
                type: "message",
                id: "one",
                message: { role: "user", content: "REVIEWER CONTEXT" },
              },
            ],
            next_before: null,
            total: 1,
            path: reviewerPath,
            system_prompt: "REVIEWER SYSTEM",
          });
        return Response.json(data);
      },
    );
    const expand = vi.spyOn(ConversationView.prototype, "setExpanded");
    const keys = new TuiKeybindingsManager(
      {
        ...TUI_KEYBINDINGS,
        "app.tools.expand": {
          defaultKeys: "ctrl+o",
          description: "Expand tools",
        },
      },
      { "app.tools.expand": "ctrl+e" },
    );
    const term = { ...terminal(), rows: 70 };
    const panel = new ResearchPanel(
      new TuiMainScreen(term),
      { fg: (_: string, text: string) => text } as Theme,
      {
        research: fixture.research,
        address: "http://127.0.0.1:9876",
        token: "test",
      } as Connection,
      vi.fn(),
      keys as KeybindingsManager,
    );
    try {
      panel.handleInput("2");
      await vi.waitFor(() =>
        expect(panel.render(70).join("\n")).toContain("Baseline"),
      );
      panel.handleInput("\x1b[B"); // Select the first Worker below the baseline.
      panel.handleInput("\r"); // Open the full-width details page.
      await vi.waitFor(() =>
        expect(panel.render(70).join("\n")).toContain("0.123456789123"),
      );
      const metrics = panel.render(70).join("\n");
      expect(metrics).toMatch(/energy:\s+0/);
      expect(metrics).toContain("Auxiliary observables");
      expect(metrics).toContain("Branch: evo-worker");
      panel.handleInput("r"); // Selected Worker reviews
      await vi.waitFor(() =>
        expect(panel.render(70).join("\n")).toContain("REVIEWER CONTEXT"),
      );
      expect(panel.render(70).join("\n")).toContain("REVIEWER SYSTEM");
      expect(panel.render(120)).toContain("Session: " + reviewerPath);
      const narrow = panel.render(44).join("\n");
      expect(narrow).toContain("↑↓ scroll   c full history");
      expect(narrow).toContain("[ earlier review   ] later review");
      expect(panel.render(60)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Population › Worker worker › Review 2 {2,}\[Context\]$/,
          ),
          expect.stringMatching(/^ *READ ONLY .*◆ Reviewer reviewer-test/),
          expect.stringMatching(/changes requested\s*$/),
          expect.stringMatching(/^Session: ….*\/review\.jsonl$/),
        ]),
      );
      expect(
        vi
          .mocked(localHttp.fetchLocal)
          .mock.calls.some(
            ([url]) =>
              String(url).includes("target=review%3Areview") &&
              String(url).includes("view=context"),
          ),
      ).toBe(true);
      panel.handleInput("c"); // Full History
      await vi.waitFor(() => {
        const output = panel.render(70).join("\n");
        expect(output).toContain("[Full History]");
        expect(output).toContain("c context");
        expect(output).toContain("REVIEWER CONTEXT");
        expect(output).not.toContain("REVIEWER SYSTEM");
      });
      expect(panel.render(44)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^Worker worker › Review 2 {2,}\[Full History\]$/,
          ),
        ]),
      );
      panel.handleInput("\x05"); // User-configured tool expansion, Reviewer
      expect(expand).toHaveBeenLastCalledWith(true);
      panel.handleInput("\x1b"); // Back to Population
      panel.handleInput("c"); // Selected Worker conversation
      await vi.waitFor(() =>
        expect(panel.render(70).join("\n")).toContain("REVIEWER CONTEXT"),
      );
      panel.handleInput("\x05");
      expect(expand).toHaveBeenLastCalledWith(false);
      expect(panel.render(70).every((line) => visibleWidth(line) <= 70)).toBe(
        true,
      );
    } finally {
      panel.dispose();
    }
  });
  it("parses quoted task paths without shell execution", () => {
    expect(parseArguments('start "/repo with spaces/research.md"')).toEqual([
      "start",
      "/repo with spaces/research.md",
    ]);
    expect(parseArguments("check '$(touch /tmp/evil)'")).toEqual([
      "check",
      "$(touch /tmp/evil)",
    ]);
    expect(() => parseArguments('start "unfinished')).toThrow();
    expect(
      parseArguments(String.raw`start C:\project\research.md`, "win32"),
    ).toEqual(["start", String.raw`C:\project\research.md`]);
    expect(
      parseArguments(
        String.raw`start "C:\project with spaces\research.md"`,
        "win32",
      ),
    ).toEqual(["start", String.raw`C:\project with spaces\research.md`]);
    expect(
      parseArguments(String.raw`check "\\server\share\research.md"`, "win32"),
    ).toEqual(["check", String.raw`\\server\share\research.md`]);
  });
  it("registers one slash command without intercepting normal Pi user input", () => {
    const commands = new Map<
        string,
        Omit<RegisteredCommand, "name" | "sourceInfo">
      >(),
      events: string[] = [],
      tools: string[] = [];
    host({
      registerTool(tool: ToolDefinition) {
        tools.push(tool.name);
      },
      registerCommand: (
        name: string,
        command: Omit<RegisteredCommand, "name" | "sourceInfo">,
      ) => commands.set(name, command),
      on: (name: string) => events.push(name),
    } as unknown as ExtensionAPI);
    expect([...commands.keys()]).toEqual(["evoresearch"]);
    expect(tools).toEqual(["background_bash", "bash_job"]);
    expect(events).not.toContain("input");
    expect(commands.get("evoresearch")!.getArgumentCompletions!("sta")).toEqual(
      [{ value: "start", label: "start" }],
    );
  });
  it("renders native assistant and tool components at narrow and wide terminal widths", () => {
    initTheme("dark", false);
    const tui = new TuiMainScreen(terminal());
    const response = fauxAssistantMessage([
      { type: "text", text: "Implementation is ready." },
      fauxToolCall("bash", { command: "echo verified" }, { id: "tool-1" }),
    ]);
    const view = new ConversationView(tui, "/tmp");
    view.reset([
      { message: { role: "user", content: "Check the assignment." } },
      { message: response as unknown as Record<string, unknown> },
      {
        message: {
          role: "toolResult",
          toolCallId: "tool-1",
          toolName: "bash",
          content: [{ type: "text", text: "verified" }],
          isError: false,
        },
      },
    ]);
    const components = view.components;
    for (const width of [55, 120]) {
      const lines = components.flatMap((c) => c.render(width));
      expect(lines.join("\n")).toContain("Implementation");
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    }
    view.dispose();
  });
  it("uses the selected session's plugin tool renderer", () => {
    initTheme("dark", false);
    const renderer = vi.fn(() => new Text("PLUGIN-CUSTOM-RENDER", 0, 0));
    const definition = {
      name: "plugin_tool",
      label: "Plugin tool",
      renderCall: renderer,
    } as unknown as ToolDefinition;
    const response = fauxAssistantMessage([
      fauxToolCall("plugin_tool", { query: "paper" }, { id: "plugin-1" }),
    ]);
    const view = new ConversationView(new TuiMainScreen(terminal()), "/tmp", {
      tool: (name) => (name === "plugin_tool" ? definition : undefined),
    });
    view.reset([{ message: response as unknown as Record<string, unknown> }]);
    expect(
      view.components.flatMap((component) => component.render(100)).join("\n"),
    ).toContain("PLUGIN-CUSTOM-RENDER");
    expect(renderer).toHaveBeenCalled();
    view.dispose();
  });
  it("closes only local history viewers when Pi quits and preserves attachment across reload", async () => {
    const events = new Map<
      string,
      (event: { reason: string }) => Promise<void>
    >();
    const shutdown = vi
      .spyOn(viewers, "closeHistoryViewers")
      .mockResolvedValue(undefined);
    const closeDashboard = vi
      .spyOn(dashboards, "closeDashboards")
      .mockResolvedValue(undefined);
    host({
      registerTool() {},
      registerCommand() {},
      on: (
        name: string,
        handler: (event: { reason: string }) => Promise<void>,
      ) => events.set(name, handler),
    } as unknown as ExtensionAPI);
    const stop = events.get("session_shutdown")!;
    for (const reason of ["reload", "new", "resume", "fork"])
      await stop({ reason });
    expect(shutdown).not.toHaveBeenCalled();
    expect(closeDashboard).not.toHaveBeenCalled();
    expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
    await stop({ reason: "quit" });
    expect(shutdown).toHaveBeenCalledOnce();
    expect(closeDashboard).toHaveBeenCalledOnce();
  });
  it("clears the previous worker immediately when the next historical log fails to load", async () => {
    initTheme("dark", false);
    const data = {
      ...fixture,
      workers: ["a", "b"].map((worker_id, created_at) => ({
        worker_id,
        created_at,
        parent_worker_id: null,
        status: "completed",
        description: "Explore the assigned research direction",
        assignment: {
          file_path: resolve(resolve("/tmp", "evo-worker"), "assignment.md"),
          content: "assignment",
        },
        worktree_path: "/tmp",
      })),
    };
    vi.spyOn(localHttp, "fetchLocal").mockImplementation(
      async (url: string) => {
        if (url.includes("target=a"))
          return Response.json({
            entries: [{ message: { role: "user", content: "ONLY WORKER A" } }],
            path: "/tmp/worker-a.jsonl",
          });
        if (url.includes("target=b"))
          throw new Error("Worker B log unavailable");
        return Response.json(data);
      },
    );
    const panel = new ResearchPanel(
      new TuiMainScreen(terminal()),
      { fg: (_color: string, text: string) => text } as Theme,
      {
        research: fixture.research,
        address: "http://127.0.0.1:9876",
        token: "private",
      } as Connection,
      vi.fn(),
    );
    try {
      panel.handleInput("2");
      await vi.waitFor(() =>
        expect(panel.render(100).join("\n")).toContain("completed"),
      );
      panel.handleInput("\x1b[B"); // Select the first Worker below the baseline.
      panel.handleInput("\r");
      panel.handleInput("c");
      await vi.waitFor(() =>
        expect(panel.render(100).join("\n")).toContain("ONLY WORKER A"),
      );
      expect(panel.render(100)).toContain("Session: /tmp/worker-a.jsonl");
      panel.handleInput("\x1b"); // Back to Worker details.
      panel.handleInput("\x1b"); // Back to the population list.
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      panel.handleInput("c");
      const switching = panel.render(100);
      expect(switching.join("\n")).not.toContain("ONLY WORKER A");
      expect(switching).toContain("Session: —");
      await vi.waitFor(() =>
        expect(panel.render(100).join("\n")).toContain(
          "Worker B log unavailable",
        ),
      );
      expect(panel.render(100).join("\n")).not.toContain("ONLY WORKER A");
    } finally {
      panel.dispose();
    }
  });
  it("dismisses completion before leaving and honors the user's interrupt binding", async () => {
    initTheme("dark", false);
    vi.spyOn(localHttp, "fetchLocal").mockImplementation(async () =>
      Response.json(fixture),
    );
    const done = vi.fn();
    const keys = new TuiKeybindingsManager(
      {
        ...TUI_KEYBINDINGS,
        "app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
        "app.exit": { defaultKeys: "ctrl+d", description: "Exit" },
      },
      { "app.interrupt": "ctrl+g" },
    );
    const panel = new ResearchPanel(
      new TuiMainScreen(terminal()),
      { fg: (_color: string, text: string) => text } as Theme,
      {
        research: fixture.research,
        address: "http://127.0.0.1:9876",
        token: "private",
      } as Connection,
      done,
      keys as KeybindingsManager,
    );
    try {
      await panel.refresh();
      panel.handleInput("\r"); // Open Researcher from Agents
      panel.handleInput("\x0e");
      panel.editor.setAutocompleteProvider(
        new CombinedAutocompleteProvider(
          [{ name: "hello" }, { name: "help" }],
          "/tmp",
        ),
      );
      panel.editor.setText("/he");
      panel.handleInput("\t");
      await vi.waitFor(() =>
        expect(panel.editor.isShowingAutocomplete()).toBe(true),
      );
      panel.handleInput("\x1b");
      expect(panel.editor.isShowingAutocomplete()).toBe(false);
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("\x07");
      expect(panel.editor.focused).toBe(false);
      panel.handleInput("\x1b"); // Back to Agents.
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("\x1b");
      expect(done).toHaveBeenCalledOnce();
    } finally {
      panel.dispose();
    }
  });
  it("uses the native editor only for Researcher input and closes without stopping the research", async () => {
    initTheme("dark", false);
    const requests: string[] = [];
    vi.spyOn(localHttp, "fetchLocal").mockImplementation(
      async (url, options) => {
        requests.push(options?.method ?? "GET");
        return Response.json(
          String(url).includes("session-log") ? { entries: [] } : fixture,
        );
      },
    );
    const tui = new TuiMainScreen(terminal()),
      done = vi.fn(),
      theme = {
        fg: (_color: string, value: string) => value,
      } as unknown as Theme;
    const panel = new ResearchPanel(
      tui,
      theme,
      {
        research: fixture.research,
        address: "http://127.0.0.1:9876",
        token: "private",
      } as Connection,
      done,
    );
    try {
      await panel.refresh();
      await new Promise((r) => setTimeout(r, 0));
      expect(panel.render(120).join("\n")).toContain("Population");
      panel.handleInput("\r"); // Open Researcher from Agents
      panel.handleInput("\x0e"); // Enter Researcher input
      expect(panel.render(120).join("\n")).toMatch(/\bINPUT +◆ Researcher/);
      panel.handleInput("\x14"); // Ctrl+T
      expect(panel.render(120).join("\n")).toMatch(/\bINPUT +◆ Researcher/);
      panel.handleInput("\x1b");
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("\x1b"); // Back to Agents.
      expect(done).not.toHaveBeenCalled();
      panel.handleInput("\x1b");
      expect(done).toHaveBeenCalledOnce();
      expect(requests.every((method) => method === "GET")).toBe(true);
    } finally {
      panel.dispose();
    }
  });
  it("loads the built package entry using Pi public extension discovery", async () => {
    const root = mkdtempSync(join(tmpdir(), "evo-host-"));
    try {
      const loader = new DefaultResourceLoader({
        cwd: root,
        agentDir: root,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        additionalExtensionPaths: [resolve("extensions/evoresearch.ts")],
      });
      await loader.reload();
      const loaded = loader.getExtensions();
      expect(loaded.errors).toEqual([]);
      expect(
        loaded.extensions.some((extension) =>
          extension.commands.has("evoresearch"),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

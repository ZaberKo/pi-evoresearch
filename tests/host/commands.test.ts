import { openDashboard, closeDashboards } from "../../src/server/dashboard.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import host from "../../src/host.js";
import { cleanResearch } from "../../src/cleanup/index.js";
import * as client from "../../src/client.js";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfig } from "../../src/config/index.js";
import type { Snapshot } from "../../src/protocol/index.js";
import { migrateDatabase } from "../../src/store/migrate.js";
import { confirmResearchCleanup } from "../../src/supervisor/recovery.js";
vi.mock("../../src/cleanup/index.js", () => ({ cleanResearch: vi.fn() }));
vi.mock("../../src/store/migrate.js", () => ({ migrateDatabase: vi.fn() }));
vi.mock("../../src/supervisor/recovery.js", async (original) => ({
  ...(await original<typeof import("../../src/supervisor/recovery.js")>()),
  confirmResearchCleanup: vi.fn(),
}));
vi.mock("../../src/server/dashboard.js", () => ({
  openDashboard: vi.fn(),
  closeDashboards: vi.fn(),
}));
vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  command: vi.fn(),
  attachResearch: vi.fn(),
  stopResearch: vi.fn(),
  startResearch: vi.fn(),
  revokeConnectionToken: vi.fn(),
  releaseResearchAttachment: vi.fn(),
  checkTask: vi.fn(async () => ({ project: [] })),
  checkProject: vi.fn(async () => []),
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
    config: mergeConfig({ dashboard: { port: 0 } }),
  },
  workers: [],
  evaluations: [],
  reviews: [],
  messages: [],
  as_of_seq: 1,
  llm: { active: 0, queued: 0, limit: 4 },
} as unknown as Snapshot;

const connection = {
  research: fixture.research,
  address: "http://127.0.0.1:9999",
  token: "test",
} as client.Connection;
const dashboardConnection = {
  ...connection,
  address: "https://127.0.0.1:10000",
  token: "dashboard-test",
};
beforeEach(() => {
  vi.mocked(openDashboard).mockResolvedValue(dashboardConnection);
  vi.mocked(client.attachResearch).mockResolvedValue(connection);
  vi.mocked(client.stopResearch).mockResolvedValue({
    ...connection,
    token: "viewer-test",
    readOnly: true,
  });
});

afterEach(() => {
  vi.resetAllMocks();
  const selection = (globalThis as any)[
    Symbol.for("pi-evoresearch:selected-research")
  ];
  if (selection) {
    selection.connection = null;
    selection.dashboardConfig = undefined;
  }
  vi.unstubAllEnvs();
});

it("requires interactive selection for clean and rejects direct arguments", async () => {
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
    ui: { notify: vi.fn(), select: vi.fn() },
  } as unknown as ExtensionCommandContext;
  expect(registered.getArgumentCompletions?.("cle")).toEqual([
    expect.objectContaining({ value: "clean" }),
  ]);
  await registered.handler("clean all", ctx);
  await registered.handler("clean", { ...ctx, hasUI: false });
  expect(cleanResearch).not.toHaveBeenCalled();
  vi.mocked(cleanResearch).mockImplementationOnce(async (_cwd, _db, select) => {
    await select("Confirm", ["Cancel"]);
    return "Cleanup cancelled.";
  });
  await registered.handler("clean", ctx);
  expect(cleanResearch).toHaveBeenCalledWith(
    ctx.cwd,
    client.statePath(),
    expect.any(Function),
    null,
  );
  expect(ctx.ui.select).toHaveBeenCalledWith("Confirm", ["Cancel"]);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleanup cancelled.", "info");
});

it("releases the saved connection and closes its dashboard when cleaning the stopped research", async () => {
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
    ui: { notify: vi.fn(), select: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  await registered.handler("stop", ctx);
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  vi.mocked(closeDashboards).mockClear();
  vi.mocked(cleanResearch).mockImplementationOnce(
    async (_cwd, _path, _select, attachment) => {
      expect(attachment?.researchId).toBe(connection.research.research_id);
      await attachment!.detach();
      expect(closeDashboards).toHaveBeenCalledOnce();
      expect(client.releaseResearchAttachment).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true }),
      );
      return "Cleaned";
    },
  );
  await registered.handler("clean", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleaned", "info");
  await registered.handler("dashboard", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("No research attached"),
    "error",
  );
});

it("asks for explicit confirmation before migrating the Pi profile database", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const select = vi.fn();
  const ctx = {
    hasUI: true,
    ui: { notify: vi.fn(), select },
  } as unknown as ExtensionCommandContext;
  await registered.handler("migrate", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("Unknown command."),
    "error",
  );
  await registered.handler("migrate-db other.sqlite", ctx);
  expect(migrateDatabase).not.toHaveBeenCalled();
  vi.mocked(migrateDatabase).mockImplementation(async (_path, confirm) => {
    if (!(await confirm!(11, 15))) return { status: "cancelled" };
    return {
      status: "migrated",
      from: 11,
      to: 15,
      backupPath: "/backup/state.sqlite",
    };
  });
  select.mockResolvedValueOnce("Cancel");
  await registered.handler("migrate-db", ctx);
  expect(migrateDatabase).toHaveBeenCalledExactlyOnceWith(
    client.statePath(),
    expect.any(Function),
  );
  expect(select).toHaveBeenCalledWith(
    expect.stringContaining(`Database: ${client.statePath()}\nFormat: 11 → 15`),
    ["Cancel", "Back up and migrate"],
  );
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    "Database migration cancelled.",
    "info",
  );

  select.mockResolvedValueOnce("Back up and migrate");
  await registered.handler("migrate-db", ctx);
  expect(select).toHaveBeenCalledTimes(2);
  expect(client.checkTask).not.toHaveBeenCalled();
  expect(client.attachResearch).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    "Database upgraded from format 11 to 15.\nBackup: /backup/state.sqlite",
    "info",
  );
});

it("requires an explicit ID and interactive confirmation for force-unlock without attaching", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const pid = 1234;
  vi.mocked(confirmResearchCleanup).mockImplementation(
    async (_path, _id, confirm) =>
      (await confirm({ instance: "old-run", pid })) ? "confirmed" : "cancelled",
  );
  const select = vi
    .fn()
    .mockResolvedValueOnce("Cancel")
    .mockResolvedValueOnce("All processes have stopped. Unlock project");
  const ctx = {
    hasUI: true,
    ui: { notify: vi.fn(), select },
  } as unknown as ExtensionCommandContext;
  expect(registered.getArgumentCompletions?.("force")).toEqual([
    expect.objectContaining({ value: "force-unlock" }),
  ]);
  await registered.handler("help", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("/evoresearch force-unlock <research_id>"),
    "info",
  );
  await registered.handler("force-unlock", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("Use /evoresearch force-unlock <research_id>"),
    "error",
  );
  await registered.handler("force-unlock abc123def456", {
    ...ctx,
    hasUI: false,
  });
  expect(confirmResearchCleanup).not.toHaveBeenCalled();
  await registered.handler("force-unlock abc123def456", ctx);
  expect(select).toHaveBeenCalledWith(
    expect.stringContaining(
      "Supervisor instance old-run · ProcessGuard PID 1234",
    ),
    ["Cancel", "All processes have stopped. Unlock project"],
  );
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    "Project unlock cancelled.",
    "info",
  );
  await registered.handler("force-unlock abc123def456", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining(
      "Process exit confirmed for research abc123def456.",
    ),
    "info",
  );
  expect(client.attachResearch).not.toHaveBeenCalled();
});

it.each([true, false])(
  "prints the URL on first open, repeated open and reattach without launching a browser (hasUI=%s)",
  async (hasUI) => {
    vi.mocked(client.attachResearch).mockResolvedValue({
      ...connection,
      research: {
        ...connection.research,
        status: "paused",
        pause_reason: "researcher_error",
        researcher_status: "failed",
      },
    } as client.Connection);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    const exec = vi.fn();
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
      hasUI,
      ui: { notify: vi.fn() },
    } as unknown as ExtensionCommandContext;
    await registered.handler("attach research", ctx);
    for (let count = 0; count < 2; count++) {
      vi.mocked(ctx.ui.notify).mockClear();
      await registered.handler("dashboard", ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        client.dashboardUrl(dashboardConnection),
        "info",
      );
    }
    await registered.handler("detach", ctx);
    expect(closeDashboards).toHaveBeenCalled();
    const next = { ...dashboardConnection, token: "new-dashboard-token" };
    vi.mocked(openDashboard).mockResolvedValue(next);
    await registered.handler("attach research", ctx);
    vi.mocked(ctx.ui.notify).mockClear();
    await registered.handler("dashboard", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      client.dashboardUrl(next),
      "info",
    );
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(
      client.dashboardUrl(dashboardConnection),
      "info",
    );
    expect(exec).not.toHaveBeenCalled();
  },
);

describe("Pi extension command restrictions", () => {
  it("does not expose compact as a host command", async () => {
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
      isProjectTrusted: () => true,
      ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
    } as unknown as ExtensionCommandContext;
    try {
      await registered.handler("start", ctx);
      vi.mocked(client.command).mockClear();
      expect(registered.getArgumentCompletions?.("compact")).toBeNull();
      await registered.handler("compact", ctx);
      expect(client.command).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining("Unknown command"),
        "error",
      );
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
    const ctx = {
      cwd: "/tmp",
      isProjectTrusted: () => true,
      ui,
    } as unknown as ExtensionCommandContext;
    vi.mocked(client.snapshot).mockClear();
    await registered.handler("start", ctx);
    await registered.handler("pause", ctx);
    await registered.handler("stop", ctx);
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(ui.setStatus).not.toHaveBeenCalled();
    expect(client.snapshot).not.toHaveBeenCalled();
    expect(ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error");
  });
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
  vi.mocked(client.startResearch).mockResolvedValue(connection);
  vi.mocked(client.snapshot).mockResolvedValue(fixture);
  const ctx = {
    cwd: "/tmp",
    isProjectTrusted: () => true,
    model: { provider: "configured", id: "a" },
    ui: { setWidget: vi.fn(), setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
  try {
    await registered.handler("start", ctx);
    expect(client.startResearch).toHaveBeenLastCalledWith("/tmp", {
      defaults: { model: "configured/a", thinkingLevel: "high" },
      projectTrusted: true,
      startupInput: undefined,
    });
    vi.mocked(client.checkProject).mockResolvedValue([
      { research: fixture.research, owner: "alive", unclean: false },
    ]);
    await registered.handler("start", {
      ...ctx,
      model: { provider: "configured", id: "b" },
    } as ExtensionCommandContext);
    expect(client.startResearch).toHaveBeenCalledOnce();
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

it("does not describe an unknown Supervisor process state as a running research", async () => {
  vi.mocked(client.checkProject).mockResolvedValue([
    { research: fixture.research, owner: "unknown", unclean: false },
  ]);
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, c: typeof registered) => {
      registered = c;
    },
  } as unknown as ExtensionAPI);
  const notify = vi.fn();
  await registered.handler("start", {
    cwd: "/tmp",
    isProjectTrusted: () => true,
    ui: { notify },
  } as unknown as ExtensionCommandContext);
  expect(client.startResearch).not.toHaveBeenCalled();
  expect(notify).toHaveBeenLastCalledWith(
    expect.stringContaining(
      `Cannot confirm that research ${fixture.research.research_id}`,
    ),
    "error",
  );
});

it.each(["new", "fork", "summary", "history", "cancel", "cancel-mode"])(
  "lists saved research before startup validation (%s)",
  async (choice) => {
    const hasConversation = ["summary", "history", "cancel-mode"].includes(
      choice,
    );
    const cancelled = choice === "cancel" || choice === "cancel-mode";
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "evo-start-picker-")));
    vi.mocked(client.checkProject).mockResolvedValue([
      {
        research: {
          ...fixture.research,
          status: "stopped",
          supervisor_instance_id: "old",
          researcher_session: hasConversation
            ? {
                file_path: join(repo, "source.jsonl"),
                session_id: "source-session",
                leaf_id: "recorded-leaf",
                last_entry_id: "recorded-leaf",
                branch_hash: "0".repeat(64),
              }
            : null,
        },
        owner: "stopped",
        unclean: true,
      },
      {
        research: {
          ...fixture.research,
          research_id: "unstarted",
          status: "stopped",
          supervisor_instance_id: null,
        },
        owner: "stopped",
        unclean: false,
      },
    ]);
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
      cwd: repo,
      isProjectTrusted: () => false,
      hasUI: true,
      ui: {
        setWidget: vi.fn(),
        setStatus: vi.fn(),
        notify: vi.fn(),
        custom: vi.fn(async () => {}),
        select: vi
          .fn(async (_title: string, choices: string[]) => {
            expect(client.startResearch).not.toHaveBeenCalled();
            return choice === "cancel-mode"
              ? undefined
              : choices[choice === "history" ? 1 : 0];
          })
          .mockImplementationOnce(async (_title, choices) => {
            expect(client.startResearch).not.toHaveBeenCalled();
            return choice === "cancel"
              ? undefined
              : choices[choice === "new" ? 0 : 1];
          }),
      },
    } as unknown as ExtensionCommandContext;
    try {
      const startupInput =
        '先看 "A" 和 worker\'s 结果。\n路径 C:\\data\\test；表达式 <x> & {{value}}';
      await registered.handler("start " + startupInput, ctx);
      expect(ctx.ui.select).toHaveBeenCalledTimes(hasConversation ? 2 : 1);
      expect(ctx.ui.select).toHaveBeenNthCalledWith(
        1,
        "Start fresh or fork a stopped research?",
        [
          "Start a new independent research",
          expect.stringContaining("Fork research · "),
        ],
      );
      if (hasConversation)
        expect(ctx.ui.select).toHaveBeenNthCalledWith(
          2,
          "How should the Researcher continue?",
          ["Continue from summary", "Continue with original conversation"],
        );
      expect(ctx.ui.custom).toHaveBeenCalledTimes(cancelled ? 0 : 1);
      expect(client.checkProject).toHaveBeenCalledExactlyOnceWith(repo);
      expect(client.checkTask).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("previous exit was incomplete"),
        "warning",
      );
      expect(client.startResearch).toHaveBeenCalledTimes(cancelled ? 0 : 1);
      if (!cancelled)
        expect(client.startResearch).toHaveBeenCalledWith(repo, {
          defaults: { model: undefined, thinkingLevel: "low" },
          startupInput,
          projectTrusted: false,
          ...(choice !== "new"
            ? { parentResearchId: fixture.research.research_id }
            : {}),
          ...(hasConversation ? { researcherForkMode: choice } : {}),
        });
    } finally {
      await registered.handler("stop", ctx);
      rmSync(repo, { recursive: true, force: true });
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
    isProjectTrusted: () => false,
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
  expect(client.checkTask).toHaveBeenCalledWith("/tmp", false);
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("previous exit was incomplete"),
    "warning",
  );
  expect(client.startResearch).not.toHaveBeenCalled();
});

it.each([false, true])(
  "reports all check results in one native notification (unclean=%s)",
  async (unclean) => {
    vi.mocked(client.checkTask).mockResolvedValue({
      path: "/tmp/research.md",
      project: [
        { research: fixture.research, owner: "stopped", unclean },
        {
          research: { ...fixture.research, research_id: "another" },
          owner: "stopped",
          unclean: false,
        },
      ],
    } as Awaited<ReturnType<typeof client.checkTask>>);
    let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
    host({
      registerTool() {},
      on: vi.fn(),
      registerCommand: (_name: string, command: typeof registered) => {
        registered = command;
      },
    } as unknown as ExtensionAPI);
    const notify = vi.fn();
    await registered.handler("check", {
      cwd: "/tmp",
      isProjectTrusted: () => true,
      hasUI: true,
      ui: { notify },
    } as unknown as ExtensionCommandContext);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /Existing research: research[\s\S]*Existing research: another[\s\S]*Task checks passed/,
      ),
      unclean ? "warning" : "info",
    );
  },
);

it("acknowledges pause only after the command succeeds", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const notify = vi.fn();
  const ctx = {
    cwd: "/tmp",
    hasUI: true,
    ui: { notify },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  notify.mockClear();
  await registered.handler("pause", ctx);
  expect(notify).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("Research paused."),
    "info",
  );
  vi.mocked(client.command).mockRejectedValueOnce(new Error("Pause failed"));
  notify.mockClear();
  await registered.handler("pause", ctx);
  expect(notify).toHaveBeenCalledExactlyOnceWith("Pause failed", "error");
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
    isProjectTrusted: () => true,
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  host(pi);
  await registered.handler("start", ctx);
  await events.get("session_shutdown")!({ reason: "reload" });
  host(pi);
  vi.mocked(closeDashboards).mockClear();
  await registered.handler("stop", ctx);
  expect(closeDashboards).toHaveBeenCalledOnce();
  expect(client.revokeConnectionToken).toHaveBeenCalledWith(connection);
  expect(client.stopResearch).toHaveBeenCalledWith(connection);
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("Research stopped;"),
    "info",
  );
  vi.mocked(closeDashboards).mockClear();
  await registered.handler("stop", ctx);
  expect(closeDashboards).not.toHaveBeenCalled();
  expect(client.stopResearch).toHaveBeenCalledOnce();
  await registered.handler("pause", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("This saved research is read only"),
    "error",
  );
});

it("keeps the dashboard open when stopping fails before the attachment changes", async () => {
  vi.mocked(client.startResearch).mockResolvedValue(connection);
  vi.mocked(client.stopResearch).mockRejectedValueOnce(
    new Error("Research is still stopping"),
  );
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    getThinkingLevel: () => "low",
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    isProjectTrusted: () => true,
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("start", ctx);
  vi.mocked(closeDashboards).mockClear();
  await registered.handler("stop", ctx);
  expect(closeDashboards).not.toHaveBeenCalled();
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining("Research is still stopping"),
    "error",
  );
});

it("revokes this Pi's control token when detaching", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    getThinkingLevel: () => "low",
    registerCommand: (_name: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  await registered.handler("detach", ctx);
  expect(closeDashboards).toHaveBeenCalled();
  expect(client.revokeConnectionToken).toHaveBeenCalledWith(connection);
  expect(client.releaseResearchAttachment).toHaveBeenCalledWith(connection);
});

it("releases the old attachment only after a successful switch", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  vi.mocked(closeDashboards).mockClear();
  vi.mocked(client.attachResearch).mockRejectedValueOnce(
    new Error("Already attached to another Pi"),
  );
  await registered.handler("attach nextresearch", ctx);
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  expect(closeDashboards).not.toHaveBeenCalled();
  const next = {
    ...connection,
    token: "next-token",
    research: { ...connection.research, research_id: "nextresearch" },
  };
  vi.mocked(client.attachResearch).mockResolvedValueOnce(next);
  await registered.handler("attach nextresearch", ctx);
  expect(client.releaseResearchAttachment).toHaveBeenCalledWith(connection);
  expect(client.releaseResearchAttachment).toHaveBeenCalledOnce();
  await registered.handler("detach", ctx);
  expect(client.releaseResearchAttachment).toHaveBeenLastCalledWith(next);
});

it("releases a new claim if replacing the old dashboard fails", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  const next = {
    ...connection,
    token: "next-token",
    research: { ...connection.research, research_id: "nextresearch" },
  };
  vi.mocked(client.attachResearch).mockResolvedValueOnce(next);
  vi.mocked(closeDashboards).mockRejectedValueOnce(
    new Error("Cannot close dashboard"),
  );
  await registered.handler("attach nextresearch", ctx);
  expect(client.releaseResearchAttachment).toHaveBeenCalledWith(next);
  expect(client.releaseResearchAttachment).not.toHaveBeenCalledWith(connection);
  expect(client.revokeConnectionToken).toHaveBeenCalledWith(next);
});

it("retains the attachment when detach cleanup fails, so detach can be retried", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  host({
    registerTool() {},
    on: vi.fn(),
    registerCommand: (_: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  vi.mocked(closeDashboards).mockRejectedValueOnce(
    new Error("Cannot close dashboard"),
  );
  await registered.handler("detach", ctx);
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  await registered.handler("detach", ctx);
  expect(client.releaseResearchAttachment).toHaveBeenCalledWith(connection);
});

it("retains attachment on reload and releases it on Pi quit after local servers close", async () => {
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  const events = new Map<
    string,
    (
      event: { reason: string },
      ctx?: { sessionManager: SessionManager },
    ) => Promise<void>
  >();
  host({
    registerTool() {},
    on: (name: string, handler: (event: { reason: string }) => Promise<void>) =>
      events.set(name, handler),
    registerCommand: (_: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd: "/tmp",
    ui: { notify: vi.fn(), setWidget: vi.fn(), setStatus: vi.fn() },
  } as unknown as ExtensionCommandContext;
  await registered.handler("attach research", ctx);
  vi.mocked(closeDashboards).mockClear();
  const child = SessionManager.inMemory();
  child.appendCustomEntry("subagent.identity", {
    session_id: child.getSessionId(),
  });
  await events.get("session_shutdown")!(
    { reason: "quit" },
    { sessionManager: child },
  );
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  expect(closeDashboards).not.toHaveBeenCalled();
  await events.get("session_shutdown")!({ reason: "reload" });
  expect(client.releaseResearchAttachment).not.toHaveBeenCalled();
  expect(closeDashboards).not.toHaveBeenCalled();
  await events.get("session_shutdown")!({ reason: "quit" });
  expect(client.releaseResearchAttachment).toHaveBeenCalledWith(connection);
  expect(vi.mocked(closeDashboards).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(client.releaseResearchAttachment).mock.invocationCallOrder[0]!,
  );
});

it("does not expose config as a host command", async () => {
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
    expect(registered.getArgumentCompletions?.("config")).toBeNull();
    await registered.handler("config", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Unknown command"),
      "error",
    );
    expect(client.command).not.toHaveBeenCalled();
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
    const older = {
      ...fixture.research,
      research_id: "older",
      created_at: 1,
      status: "stopped" as const,
      researcher_status: "stopped" as const,
    };
    vi.mocked(client.checkProject).mockResolvedValue([
      { research: fixture.research, owner: "alive", unclean: false },
      { research: older, owner: "stopped", unclean: false },
    ]);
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
    expect(client.checkProject).not.toHaveBeenCalled();
    expect(client.attachResearch).not.toHaveBeenCalled();
    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();

    await registered.handler("attach", ctx);
    expect(ctx.ui.select).toHaveBeenCalledWith(
      "Attach to research from this Git project",
      expect.arrayContaining([
        expect.stringContaining("older · Research · stopped"),
      ]),
    );
    expect(client.checkProject).toHaveBeenCalledWith(
      "/project",
      client.statePath(),
      "attach",
    );
    expect(client.attachResearch).toHaveBeenCalledWith(ctx.cwd, "older");
    expect(client.startResearch).not.toHaveBeenCalled();
    await registered.handler(action, ctx);
    if (action === "view") expect(ctx.ui.custom).toHaveBeenCalled();
    // Attaching to a running background Supervisor allows management from any Pi.
    await registered.handler("pause", ctx);
    expect(client.command).toHaveBeenCalledWith(connection, "pause");
  },
);

it("cancels the research picker without opening a viewer", async () => {
  vi.mocked(client.checkProject).mockResolvedValue([
    { research: fixture.research, owner: "alive", unclean: false },
    {
      research: { ...fixture.research, research_id: "other" },
      owner: "stopped",
      unclean: false,
    },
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
  vi.mocked(client.checkProject).mockResolvedValue([
    { research: fixture.research, owner: "alive", unclean: false },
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
    ctx.cwd,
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
  expect(client.attachResearch).toHaveBeenCalledWith(ctx.cwd, "research");
  expect(client.checkProject).not.toHaveBeenCalled();
  expect(ctx.ui.select).not.toHaveBeenCalled();
  vi.mocked(client.attachResearch).mockRejectedValueOnce(
    new Error("Unknown research"),
  );
  await registered.handler("attach missing", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith("Unknown research", "error");
  await registered.handler("dashboard", ctx);
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    client.dashboardUrl(dashboardConnection),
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
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      "Resume accepted. Use /evoresearch view to inspect Agent status.",
      "info",
    );
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.anything(), "error");
    submit.mockRejectedValueOnce(new Error("Resume failed"));
    vi.mocked(ctx.ui.notify).mockClear();
    await registered.handler("resume", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
      "Resume failed",
      "error",
    );
  } finally {
    submit.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it("captures Dashboard settings at attach, keeps them across reload/stop, and rereads on a new attachment", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-attachment-config-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  const configDir = join(root, ".pi", "evoresearch");
  mkdirSync(configDir, { recursive: true });
  const configFile = join(configDir, "config.jsonc");
  const login = { username: "research", password: "attachment-password" };
  const write = (port: number, strict_host_check?: boolean) =>
    writeFileSync(
      configFile,
      JSON.stringify({
        dashboard: { port, strict_host_check, basic_auth: login },
      }),
    );
  const attached = {
    ...connection,
    research: {
      ...fixture.research,
      ...researchFixtureDocuments({ repo: root }),
      baseline: baselineFixture(root),
    },
  };
  vi.mocked(client.attachResearch).mockResolvedValue(attached);
  vi.mocked(client.stopResearch).mockResolvedValue({
    ...attached,
    token: "viewer",
    readOnly: true,
  });
  let registered!: Omit<RegisteredCommand, "name" | "sourceInfo">;
  const events = new Map<string, (event: any) => Promise<void>>();
  const pi = {
    registerTool() {},
    on: (name: string, handler: (event: any) => Promise<void>) =>
      events.set(name, handler),
    exec: vi.fn(async () => ({ code: 1 })),
    registerCommand: (_: string, command: typeof registered) => {
      registered = command;
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/unrelated-project",
    hasUI: false,
    ui: { notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
  try {
    write(0);
    host(pi);
    await registered.handler("attach research", ctx);
    write(41000, true);
    await registered.handler("dashboard", ctx);
    expect(openDashboard).toHaveBeenLastCalledWith(
      expect.any(String),
      attached,
      {
        dashboardConfig: {
          host: "127.0.0.1",
          port: 0,
          tls: null,
          strict_host_check: false,
          basic_auth: login,
        },
      },
    );
    await events.get("session_shutdown")!({ reason: "reload" });
    host(pi);
    await registered.handler("stop", ctx);
    await registered.handler("dashboard", ctx);
    expect(
      vi.mocked(openDashboard).mock.lastCall?.[2].dashboardConfig.port,
    ).toBe(0);
    await registered.handler("detach", ctx);
    await registered.handler("attach research", ctx);
    await registered.handler("dashboard", ctx);
    expect(
      vi.mocked(openDashboard).mock.lastCall?.[2].dashboardConfig,
    ).toMatchObject({ port: 41000, strict_host_check: true });
    await events.get("session_shutdown")!({ reason: "quit" });
    write(42000);
    host(pi);
    await registered.handler("attach research", ctx);
    await registered.handler("dashboard", ctx);
    expect(
      vi.mocked(openDashboard).mock.lastCall?.[2].dashboardConfig.port,
    ).toBe(42000);
    expect(attached.research.config.effective.dashboard.port).toBe(0);
  } finally {
    await registered.handler("detach", ctx);
    rmSync(root, { recursive: true, force: true });
  }
});

import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createBackgroundExtension } from "./background/extension.js";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  checkTask,
  checkProject,
  attachResearch,
  startResearch,
  stopResearch,
  command,
  snapshot,
  dashboardUrl,
  resumeResearch,
  statePath,
  revokeConnectionToken,
  releaseResearchAttachment,
  type Connection,
} from "./client.js";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveConfig } from "./config/index.js";
import { repositoryRoot } from "./git.js";
import { cleanResearch } from "./cleanup/index.js";
import { projectConflictMessage } from "./supervisor/project.js";
import {
  confirmResearchCleanup,
  reconcileInterruptedResearches,
} from "./supervisor/recovery.js";
import type { ResearcherForkMode } from "./supervisor/researcher-context.js";
import { errorMessage } from "./util.js";
import type { DashboardConfig, TaskLimits } from "./protocol/index.js";
import { parseTask, researchTask } from "./task/index.js";
import { openDashboard, closeDashboards } from "./server/dashboard.js";
import runtimeBridge, {
  hasRuntimeBinding,
} from "./delegation/runtime-bridge.js";
import { ResearchPanel } from "./ui/panel.js";
import { panelPreferences } from "./ui/preferences.js";
import { migrateDatabase } from "./store/migrate.js";
import {
  closeHistoryViewer,
  closeHistoryViewers,
} from "./server/history-viewer.js";
export { ResearchPanel } from "./ui/panel.js";

const LIMIT_KEYS = [
  "max_concurrent_workers",
  "max_proposals",
  "max_walltime",
  "max_parallel_evaluations",
  "evaluation_timeout_seconds",
] as const satisfies readonly (keyof TaskLimits)[];
function sameLimits(left: TaskLimits, right: TaskLimits) {
  return LIMIT_KEYS.every((key) => left[key] === right[key]);
}
function requireNoArguments(action: string, rest: string[]) {
  if (!rest.length) return;
  const readsFile =
    action === "check" || action === "start" || action === "resume";
  throw new Error(
    "/evoresearch " +
      action +
      " takes no arguments." +
      (readsFile
        ? action === "resume"
          ? " It reads the attached research task."
          : " It reads research.md at the current Git repository root."
        : ""),
  );
}
const COMMANDS = [
  "help",
  "check",
  "start",
  "attach",
  "detach",
  "view",
  "dashboard",
  "pause",
  "stop",
  "resume",
  "clean",
  "migrate-db",
  "force-unlock",
];
const COMMAND_DESCRIPTIONS: Record<string, string> = {
  clean: "Delete local files and Worker branches for stopped research",
  "migrate-db": "Back up and upgrade the saved research database",
  "force-unlock":
    "Unlock the project after verifying that leftover processes have stopped",
  attach: "Connect to an existing research; choose one or provide its ID",
  detach: "Disconnect this Pi from the selected research; leave it running",
  pause: "Pause new role dialogue and summary requests",
  resume: "Resume current Agents and retry API errors; read research.md limits",
  stop: "Cancel roles and managed processes; keep records and Pi open",
};
const HELP = [
  "/evoresearch check · validate research.md and required Pi plugins",
  "/evoresearch start [user_prompt] · start from research.md with optional user input",
  "/evoresearch attach [research_id] · connect to a running or saved research",
  "/evoresearch detach · disconnect this Pi; leave background research running",
  "/evoresearch view · agent tree, population and settings",
  "/evoresearch dashboard · start or reuse the dashboard and print its URL",
  "/evoresearch pause · pause new role dialogue and summary requests",
  "/evoresearch resume · continue current Agents; read attached research.md for limit changes",
  "/evoresearch stop · cancel roles and managed processes; save records, keep Pi open",
  "",
  "Maintenance and recovery",
  "/evoresearch clean · select stopped research to delete its files, Worker branches, run refs and exclusive local LFS data",
  "/evoresearch migrate-db · back up and upgrade the saved research database",
  "/evoresearch force-unlock <research_id> · use only when prompted, after verifying that all leftover processes have stopped",
  "",
  "API recovery retains the original conversations and completed experiments.",
  "Outside the panel, input goes to your ordinary Pi session. Esc returns there.",
  "Research runs in the background after Pi exits. Reconnect with attach; stop ends it.",
  "Each research allows one attached Pi. Detach or quit before connecting from another Pi.",
].join("\n");
export function parseArguments(
  text: string,
  platform = process.platform,
): string[] {
  const parts: string[] = [];
  let current = "",
    quote = "",
    escaped = false,
    started = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
      continue;
    }
    // Windows paths use literal backslashes; only escape a quote there.
    if (
      character === "\\" &&
      quote !== "'" &&
      (platform !== "win32" || text[index + 1] === '"')
    ) {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      else current += character;
      started = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started) {
        parts.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (escaped || quote)
    throw new Error("Unclosed quote or escape in command arguments.");
  if (started) parts.push(current);
  return parts;
}
// Preserve the selected research across Pi extension reloads in this process.
const selectionKey = Symbol.for("pi-evoresearch:selected-research");
const selectionRoot = globalThis as typeof globalThis & {
  [selectionKey]?: {
    connection: Connection | null;
    dashboardConfig?: DashboardConfig;
  };
};
const selection = (selectionRoot[selectionKey] ??= { connection: null });

export default function evoresearch(pi: ExtensionAPI) {
  runtimeBridge(pi);
  if (hasRuntimeBinding()) return;
  createBackgroundExtension().extension(pi);
  let connection: Connection | null = selection.connection;
  let panel: ResearchPanel | undefined;
  const clear = () => {
    panel?.dispose();
    panel = undefined;
  };
  const attach = async (value: Connection) => {
    const previous = connection;
    const sameResearch =
      previous?.research.research_id === value.research.research_id;
    const sameConnection =
      sameResearch &&
      previous?.address === value.address &&
      previous.token === value.token;
    let dashboardConfig = selection.dashboardConfig;
    try {
      if (!sameResearch || !dashboardConfig)
        dashboardConfig = (
          await resolveConfig(researchTask(value.research).repo, getAgentDir())
        ).effective.dashboard;
      if (!sameConnection) await closeDashboards();
      if (previous && previous.token !== value.token) {
        if (previous.readOnly && (!sameResearch || !value.readOnly))
          await closeHistoryViewer(statePath(), previous.research.research_id);
        revokeConnectionToken(previous);
      }
      clear();
      if (previous && !sameResearch) await releaseResearchAttachment(previous);
    } catch (error) {
      // Connecting the new research acquired its claim first. If replacing
      // the old UI fails, do not strand a second claim in this Pi.
      if (!sameConnection) revokeConnectionToken(value);
      if (!sameResearch) {
        if (value.readOnly)
          await closeHistoryViewer(statePath(), value.research.research_id);
        await releaseResearchAttachment(value);
      }
      throw error;
    }
    connection = value;
    selection.connection = value;
    selection.dashboardConfig = dashboardConfig;
  };
  const openPanel = async (ctx: ExtensionCommandContext) => {
    if (!connection) throw new Error("No research selected.");
    await ctx.ui.custom<void>(
      (tui, theme, keys, done) =>
        (panel = new ResearchPanel(
          tui,
          theme,
          connection!,
          () => {
            panel = undefined;
            done();
          },
          keys,
          selection.dashboardConfig,
          panelPreferences(pi.getSettings()),
        )),
      {
        overlay: true,
        overlayOptions: {
          width: "100%",
          maxHeight: "100%",
          anchor: "top-left",
        },
      },
    );
  };
  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" || ctx.mode !== "tui") return;
    try {
      const reports = await reconcileInterruptedResearches(statePath());
      if (reports.length)
        ctx.ui.notify(
          reports
            .map(({ researchId, project, error }) =>
              error === undefined
                ? `EvoResearch recovered interrupted research ${researchId} (${project}).`
                : `EvoResearch could not recover research ${researchId} (${project}): ${error}`,
            )
            .join("\n"),
          "warning",
        );
    } catch (error) {
      ctx.ui.notify(
        `EvoResearch could not check interrupted research: ${errorMessage(error)}`,
        "warning",
      );
    }
  });
  pi.on("session_shutdown", async (event) => {
    clear();
    if (event.reason === "quit") {
      const previous = connection;
      connection = null;
      selection.connection = null;
      selection.dashboardConfig = undefined;
      await closeDashboards();
      await closeHistoryViewers();
      if (previous) {
        revokeConnectionToken(previous);
        await releaseResearchAttachment(previous);
      }
    }
  });
  pi.registerCommand("evoresearch", {
    description:
      "Population research: task files, experiments and native agent conversations",
    getArgumentCompletions: (prefix) => {
      const items = COMMANDS.filter((name) => name.startsWith(prefix)).map(
        (name) => ({
          value: name,
          label: name,
          description: COMMAND_DESCRIPTIONS[name],
        }),
      );
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      try {
        // Startup input is prose, not shell arguments: retain quotes, backslashes and newlines.
        const startup = /^\s*start(?:\s([\s\S]*))?$/.exec(args);
        const startupInput = startup?.[1]?.trim() ? startup[1] : undefined;
        const [name, ...rest] = startup ? ["start"] : parseArguments(args);
        const action = name ?? (connection ? "view" : "help");
        if (!COMMANDS.includes(action))
          throw new Error("Unknown command.\n" + HELP);
        if (action === "help") {
          ctx.ui.notify(HELP, "info");
          return;
        }
        if (action === "clean") {
          requireNoArguments(action, rest);
          if (!ctx.hasUI)
            throw new Error(
              "Open interactive Pi to select and confirm research cleanup.",
            );
          const result = await cleanResearch(
            ctx.cwd,
            statePath(),
            (title, options) => ctx.ui.select(title, options),
          );
          ctx.ui.notify(result, "info");
          return;
        }
        if (action === "migrate-db") {
          requireNoArguments(action, rest);
          const path = statePath();
          const result = await migrateDatabase(path, async (from, to) => {
            if (!ctx.hasUI)
              throw new Error(
                "Open interactive Pi to confirm /evoresearch migrate-db.",
              );
            const migrate = "Back up and migrate";
            return (
              (await ctx.ui.select(
                `Migrate EvoResearch database?\nDatabase: ${path}\nFormat: ${from} → ${to}\nThis upgrades all projects in this database.`,
                ["Cancel", migrate],
              )) === migrate
            );
          });
          if (result.status === "cancelled") {
            ctx.ui.notify("Database migration cancelled.", "info");
            return;
          }
          if (result.status === "migrated")
            ctx.ui.notify(
              `Database upgraded from format ${result.from} to ${result.to}.\nBackup: ${result.backupPath}`,
              "info",
            );
          else
            ctx.ui.notify(
              result.status === "current"
                ? `Database is already at format ${result.version}.`
                : result.status === "empty"
                  ? "The database is empty. There is no saved research to migrate."
                  : "No saved research database to migrate.",
              "info",
            );
          return;
        }
        if (action === "force-unlock") {
          if (rest.length !== 1)
            throw new Error("Use /evoresearch force-unlock <research_id>.");
          if (!ctx.hasUI)
            throw new Error(
              "Open interactive Pi to confirm the project unlock.",
            );
          const researchId = rest[0]!;
          const result = await confirmResearchCleanup(
            statePath(),
            researchId,
            async ({ instance, pid, error }) => {
              const confirm = "All processes have stopped. Unlock project";
              return (
                (await ctx.ui.select(
                  [
                    `Unlock the project for stopped research ${researchId}?`,
                    `Supervisor instance ${instance} · ProcessGuard PID ${pid}`,
                    error,
                    "Verify that all Git, shell and experiment processes from this research have stopped. This command will not stop them.",
                  ]
                    .filter(Boolean)
                    .join("\n"),
                  ["Cancel", confirm],
                )) === confirm
              );
            },
          );
          ctx.ui.notify(
            result === "cancelled"
              ? "Project unlock cancelled."
              : result === "already-confirmed"
                ? `Process cleanup for research ${researchId} was already confirmed.`
                : `Process exit confirmed for research ${researchId}. Retry the blocked command.`,
            "info",
          );
          return;
        }
        if (action === "check" || action === "start") {
          requireNoArguments(action, rest);
          const projectTrusted = ctx.isProjectTrusted();
          const checked =
            action === "check"
              ? await checkTask(ctx.cwd, projectTrusted)
              : null;
          const project = checked?.project ?? (await checkProject(ctx.cwd));
          const existing = project
            .filter((record) => !record.cleaned)
            .map(
              (record) =>
                "Existing research: " +
                record.research.research_id +
                " · " +
                record.owner +
                (record.unclean
                  ? " · previous exit was incomplete; interruption records reconciled (actual exit time/cause unknown)."
                  : ""),
            );
          const checkLevel = project.some((record) => record.unclean)
            ? "warning"
            : "info";
          if (checked) {
            ctx.ui.notify(
              [
                ...existing,
                "Task checks passed (pi-subagents installed and enabled): " +
                  checked.path,
              ].join("\n"),
              checkLevel,
            );
            return;
          }
          if (existing.length) ctx.ui.notify(existing.join("\n"), checkLevel);
          const active = project.find((record) => record.owner !== "stopped");
          if (active)
            throw new Error(
              projectConflictMessage(
                active.research.research_id,
                active.owner === "unknown",
              ),
            );
          const saved = project
            .filter((record) => !record.cleaned)
            .map(({ research }) => research)
            .filter((research) => research.supervisor_instance_id);
          let parentResearchId: string | undefined;
          let researcherForkMode: ResearcherForkMode | undefined;
          if (ctx.hasUI && saved.length) {
            const repo = await repositoryRoot(ctx.cwd);
            // Locate the task for the picker. Startup handles reading and validation.
            const taskPath = await realpath(join(repo, "research.md")).catch(
              () => undefined,
            );
            const previous = saved.filter(
              ({ research_instructions }) =>
                resolve(research_instructions.file_path) === taskPath,
            );
            if (previous.length) {
              const choices = [
                "Start a new independent research",
                ...previous.map(
                  (research) =>
                    "Fork " +
                    research.research_id +
                    " · " +
                    new Date(research.created_at).toLocaleString() +
                    " · " +
                    research.status,
                ),
              ];
              const choice = await ctx.ui.select(
                "Start fresh or fork a stopped research?",
                choices,
              );
              if (!choice) return;
              const parent = previous[choices.indexOf(choice) - 1];
              parentResearchId = parent?.research_id;
              if (parent?.researcher_session?.leaf_id) {
                const summary = "Continue from summary";
                const history = "Continue with original conversation";
                const context = await ctx.ui.select(
                  "How should the Researcher continue?",
                  [summary, history],
                );
                if (!context) return;
                researcherForkMode =
                  context === history ? "history" : "summary";
              }
            }
          }
          await attach(
            await startResearch(ctx.cwd, {
              defaults: {
                model: ctx.model
                  ? ctx.model.provider + "/" + ctx.model.id
                  : undefined,
                thinkingLevel: pi.getThinkingLevel(),
              },
              startupInput,
              projectTrusted,
              ...(parentResearchId ? { parentResearchId } : {}),
              ...(researcherForkMode ? { researcherForkMode } : {}),
            }),
          );
          ctx.ui.notify(
            (parentResearchId
              ? `Research forked from ${parentResearchId}: `
              : "Research started: ") + connection!.research.research_id,
            "info",
          );
          if (ctx.hasUI) await openPanel(ctx);
          return;
        }
        if (action === "detach") {
          requireNoArguments(action, rest);
          const previous = connection;
          clear();
          await closeDashboards();
          if (previous?.readOnly)
            await closeHistoryViewer(
              statePath(),
              previous.research.research_id,
            );
          if (previous) {
            revokeConnectionToken(previous);
            await releaseResearchAttachment(previous);
          }
          connection = null;
          selection.connection = null;
          selection.dashboardConfig = undefined;
          ctx.ui.notify(
            previous
              ? "Detached from research: " + previous.research.research_id
              : "No research attached.",
            "info",
          );
          return;
        }
        if (action === "attach") {
          if (rest.length > 1)
            throw new Error("Use /evoresearch attach [research_id].");
          let researchId = rest[0];
          if (!researchId) {
            if (!ctx.hasUI)
              throw new Error(
                "Research selection requires interactive Pi. Use /evoresearch attach <research_id>.",
              );
            const saved = await checkProject(ctx.cwd);
            if (!saved.length)
              throw new Error("No saved research exists for this Git project.");
            const choices = saved.map(
              ({ research: item, cleaned }) =>
                `${item.research_id} · ${researchTask(item).title} · ${cleaned ? "files cleaned" : item.status} · ${new Date(item.created_at).toLocaleString()}`,
            );
            const choice = await ctx.ui.select(
              "Attach to research from this Git project",
              choices,
            );
            if (!choice) return;
            researchId = saved[choices.indexOf(choice)]?.research.research_id;
            if (!researchId) return;
          }
          const value = await attachResearch(researchId);
          await attach(value);
          ctx.ui.notify(
            "Attached to research: " +
              value.research.research_id +
              (value.readOnly ? " · saved research, read only" : ""),
            "info",
          );
          return;
        }
        if (action === "view" || action === "dashboard")
          requireNoArguments(action, rest);
        if (!connection)
          throw new Error(
            "No research attached. Use /evoresearch attach [research_id], or /evoresearch start to start a research.",
          );
        if (action === "stop") {
          if (rest.length)
            throw new Error("Use /evoresearch stop without arguments.");
          if (connection.readOnly) {
            ctx.ui.notify("This saved research is already stopped.", "info");
            return;
          }
          await attach(await stopResearch(connection));
          ctx.ui.notify(
            "Research stopped; logs and interruption records saved. Use /evoresearch view or dashboard for read-only inspection.",
            "info",
          );
          return;
        }
        if (action === "view") {
          if (!ctx.hasUI)
            throw new Error(
              "The research panel requires interactive Pi. Use /evoresearch dashboard for browser access.",
            );
          await openPanel(ctx);
          return;
        }
        if (action === "dashboard") {
          const url = dashboardUrl(
            await openDashboard(statePath(), connection, {
              dashboardConfig: selection.dashboardConfig!,
            }),
          );
          ctx.ui.notify(url, "info");
          return;
        }
        if (action === "pause" || action === "resume") {
          if (connection.readOnly)
            throw new Error(
              "This saved research is read only. Use /evoresearch start to fork it.",
            );
          requireNoArguments(action, rest);
          if (action === "resume") {
            const current = (await snapshot(connection)).research;
            const frozen = researchTask(current);
            const path = frozen.path;
            const task = await parseTask(path, frozen.repo);
            if (
              task.repo !== frozen.repo ||
              task.comparison_hash !== frozen.comparison_hash
            )
              throw new Error(
                "resume reads research.md and must preserve base_branch, repository, the research spec and the task text apart from limits. Change only limits; use start for a different research.",
              );
            await resumeResearch(
              connection,
              sameLimits(task.limits, current.limits) ? undefined : path,
            );
            ctx.ui.notify(
              "Resume accepted. Use /evoresearch view to inspect Agent status.",
              "info",
            );
          } else {
            await command(connection, action);
            ctx.ui.notify(
              "Research paused. Running requests, tools and experiments can finish.",
              "info",
            );
          }
          return;
        }
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
  });
}

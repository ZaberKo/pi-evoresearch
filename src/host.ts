import { resolve } from "node:path";
import { createBackgroundExtension } from "./background/extension.js";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  checkTask,
  attachResearch,
  startResearch,
  loadResearch,
  stopResearch,
  command,
  snapshot,
  dashboardUrl,
  resumeResearch,
  statePath,
  type Connection,
} from "./client.js";
import { resolveConfig } from "./config/index.js";
import type { TaskLimits } from "./protocol/index.js";
import { parseTask, researchTask } from "./task/index.js";
import { openDashboard, closeDashboards } from "./server/dashboard.js";
import runtimeBridge, {
  hasRuntimeBinding,
} from "./delegation/runtime-bridge.js";
import { ResearchPanel } from "./ui/panel.js";
import {
  closeHistoryViewer,
  closeHistoryViewers,
  projectResearches,
} from "./server/history-viewer.js";
export { ResearchPanel } from "./ui/panel.js";

const RESEARCH_FILE = "research.md";
const LIMIT_KEYS = [
  "max_concurrent_workers",
  "max_proposals",
  "max_walltime",
  "max_parallel_evaluations",
  "evaluation_timeout_seconds",
] as const satisfies readonly (keyof TaskLimits)[];
function researchFile(cwd: string) {
  return resolve(cwd, RESEARCH_FILE);
}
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
      (readsFile ? " It reads research.md in the current directory." : ""),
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
  "config",
  "compact",
  "pause",
  "stop",
  "resume",
];
const COMMAND_DESCRIPTIONS: Record<string, string> = {
  attach: "Connect to an existing research; choose one or provide its ID",
  detach: "Disconnect this Pi from the selected research; leave it running",
  pause: "Pause new proposals; accepted and queued Workers continue",
  resume:
    "Allow new proposals, or retry a failed Researcher; read research.md limits",
  stop: "Cancel roles and managed processes; keep records and Pi open",
};
const HELP = [
  "/evoresearch check · validate research.md and required Pi plugins",
  "/evoresearch start · start from research.md in the current directory",
  "/evoresearch attach [research_id] · connect to a running or saved research",
  "/evoresearch detach · disconnect this Pi; leave background research running",
  "/evoresearch view · agent tree, population and settings",
  "/evoresearch dashboard · open the local browser",
  "/evoresearch config · inspect fixed research settings",
  "/evoresearch compact [researcher] · compact Researcher when idle",
  "/evoresearch pause · stop new proposals; accepted/queued Workers continue",
  "/evoresearch resume · allow new proposals; read attached research.md for limit changes",
  "/evoresearch stop · cancel roles and managed processes; save records, keep Pi open",
  "Pause does not freeze Researcher conversations. Resume does not restart Workers.",
  "Outside the panel, input goes to your ordinary Pi session. Esc returns there.",
  "Research runs in the background after Pi exits. Reconnect with attach; stop ends it.",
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
  [selectionKey]?: { connection: Connection | null };
};
const selection = (selectionRoot[selectionKey] ??= { connection: null });

export default function evoresearch(pi: ExtensionAPI) {
  runtimeBridge(pi);
  if (hasRuntimeBinding()) return;
  createBackgroundExtension().extension(pi);
  let connection: Connection | null = selection.connection;
  let currentContext: ExtensionCommandContext | undefined;
  let panel: ResearchPanel | undefined;
  const clear = () => {
    panel?.dispose();
    panel = undefined;
    currentContext?.ui.setWidget("evoresearch", undefined);
    currentContext?.ui.setStatus("evoresearch", undefined);
    currentContext = undefined;
  };
  const attach = async (value: Connection, ctx: ExtensionCommandContext) => {
    await closeDashboards();
    clear();
    connection = value;
    selection.connection = value;
    currentContext = ctx;
    // Clear any widgets left by a previously loaded extension version.
    ctx.ui.setWidget("evoresearch", undefined);
    ctx.ui.setStatus("evoresearch", undefined);
    return true;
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
  pi.on("session_shutdown", async (event) => {
    clear();
    if (event.reason === "quit") {
      connection = null;
      selection.connection = null;
      await closeDashboards();
      await closeHistoryViewers();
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
        const [name, ...rest] = parseArguments(args);
        const action = name ?? (connection ? "view" : "help");
        if (action === "help") {
          ctx.ui.notify(HELP, "info");
          return;
        }
        if (action === "check" || action === "start") {
          requireNoArguments(action, rest);
          const path = researchFile(ctx.cwd);
          const checked = await checkTask(path);
          for (const record of checked.project) {
            ctx.ui.notify(
              "Existing research: " +
                record.research.research_id +
                " · " +
                record.owner +
                (record.unclean
                  ? " · previous exit was incomplete; interruption records reconciled (actual exit time/cause unknown)."
                  : ""),
              record.unclean ? "warning" : "info",
            );
          }
          if (action === "check") {
            ctx.ui.notify(
              "Task checks passed (pi-subagents installed and enabled): " +
                path,
              "info",
            );
          } else {
            const active = checked.project.find(
              (record) => record.owner !== "stopped",
            );
            if (active)
              throw new Error(
                "This Git project already has a running research: " +
                  active.research.research_id +
                  ". Use /evoresearch attach " +
                  active.research.research_id +
                  " to connect; stop it before starting another.",
              );
            const previous = checked.project
              .map((record) => record.research)
              .filter(
                (research) =>
                  research.instance_id &&
                  resolve(research.research_instructions.file_path) ===
                    checked.path,
              );
            if (ctx.hasUI && previous.length) {
              const choices = [
                "Start a new independent research",
                ...previous.map(
                  (research) =>
                    "Load " +
                    research.research_id +
                    " · " +
                    new Date(research.created_at).toLocaleString() +
                    " · " +
                    research.status,
                ),
              ];
              const choice = await ctx.ui.select(
                "Stopped research exists for this task. Start fresh or load its saved progress?",
                choices,
              );
              if (!choice) return;
              const index = choices.indexOf(choice);
              if (index > 0) {
                if (
                  !(await attach(
                    await loadResearch(previous[index - 1]!.research_id),
                    ctx,
                  ))
                )
                  return;
                ctx.ui.notify(
                  "Research loaded with a new Researcher context: " +
                    connection!.research.research_id,
                  "info",
                );
                if (ctx.hasUI) await openPanel(ctx);
                return;
              }
            }
            if (
              !(await attach(
                await startResearch(path, {
                  model: ctx.model
                    ? ctx.model.provider + "/" + ctx.model.id
                    : undefined,
                  thinkingLevel: pi.getThinkingLevel(),
                }),
                ctx,
              ))
            )
              return;
            ctx.ui.notify(
              "Research started: " + connection!.research.research_id,
              "info",
            );
            if (ctx.hasUI) await openPanel(ctx);
          }
          return;
        }
        if (action === "detach") {
          requireNoArguments(action, rest);
          const previous = connection;
          clear();
          connection = null;
          selection.connection = null;
          await closeDashboards();
          if (previous?.readOnly)
            await closeHistoryViewer(
              statePath(),
              previous.research.research_id,
            );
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
            const saved = await projectResearches(statePath(), ctx.cwd);
            if (!saved.length)
              throw new Error("No saved research exists for this Git project.");
            const choices = saved.map(
              (item) =>
                `${item.research_id} · ${researchTask(item).title} · ${item.status} · ${new Date(item.created_at).toLocaleString()}`,
            );
            const choice = await ctx.ui.select(
              "Attach to research from this Git project",
              choices,
            );
            if (!choice) return;
            researchId = saved[choices.indexOf(choice)]?.research_id;
            if (!researchId) return;
          }
          const value = await attachResearch(researchId);
          await attach(value, ctx);
          ctx.ui.notify(
            "Attached to research: " +
              value.research.research_id +
              (value.readOnly ? " · saved research, read only" : ""),
            "info",
          );
          return;
        }
        if (action === "config" && rest.length)
          throw new Error(
            "Research configuration is fixed at start. Use /evoresearch config to inspect it; start a new research to apply changed configuration.",
          );
        if (action === "config" && !connection) {
          ctx.ui.notify(
            JSON.stringify(
              await resolveConfig(ctx.cwd, getAgentDir()),
              null,
              2,
            ),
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
        if (!currentContext && !(await attach(connection, ctx))) return;
        if (action === "stop") {
          if (rest.length)
            throw new Error("Use /evoresearch stop without arguments.");
          await closeDashboards();
          if (connection.readOnly) {
            ctx.ui.notify("This saved research is already stopped.", "info");
            return;
          }
          await attach(await stopResearch(connection), ctx);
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
            await openDashboard(statePath(), connection),
          );
          const opener =
            process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? null
                : "xdg-open";
          if (opener) {
            const result = await pi.exec(opener, [url]);
            if (result.code === 0) return;
          }
          ctx.ui.notify(url, "info");
          return;
        }
        if (action === "pause" || action === "resume") {
          if (connection.readOnly)
            throw new Error(
              "This saved research is read only. Use /evoresearch start to load stopped research.",
            );
          requireNoArguments(action, rest);
          if (action === "resume") {
            const current = (await snapshot(connection)).research;
            const frozen = researchTask(current);
            const path = frozen.path;
            const task = await parseTask(path);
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
          } else await command(connection, action);
          return;
        }
        if (action === "compact") {
          if (
            rest.length > 1 ||
            (rest[0] !== undefined && rest[0] !== "researcher")
          )
            throw new Error(
              "Use /evoresearch compact [researcher]. Worker compaction is automatic.",
            );
          await command(connection, "compact", {
            target: rest[0] ?? "researcher",
          });
          ctx.ui.notify(
            "Compaction requested; it waits for the current operation to finish.",
            "info",
          );
          return;
        }
        if (action === "config") {
          const research = (await snapshot(connection)).research;
          ctx.ui.notify(JSON.stringify(research.config, null, 2), "info");
          return;
        }
        throw new Error("Unknown command.\n" + HELP);
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
    },
  });
}

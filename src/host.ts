import { resolve } from "node:path";
import { createBackgroundExtension } from "./background/extension.js";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { Snapshot } from "./protocol/index.js";
import { TERMINAL_WORKERS } from "./protocol/index.js";
import {
  checkTask,
  startResearch,
  loadResearch,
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
import runtimeBridge, {
  hasRuntimeBinding,
} from "./delegation/runtime-bridge.js";
import {
  shutdownOwnedResearches,
  stopOwnedResearch,
} from "./supervisor/embedded.js";
import { ResearchPanel } from "./ui/panel.js";
import {
  openHistoryViewer,
  closeHistoryViewers,
  latestProjectResearch,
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
  "view",
  "dashboard",
  "config",
  "compact",
  "pause",
  "stop",
  "resume",
];
const HELP = [
  "/evoresearch check · validate research.md in the current directory",
  "/evoresearch start · start from research.md in the current directory",
  "/evoresearch view · agent tree, population and settings",
  "/evoresearch dashboard · open the local browser",
  "/evoresearch config · inspect fixed research settings",
  "/evoresearch compact [researcher] · compact Researcher when idle",
  "/evoresearch pause | resume · resume reads research.md for limit changes",
  "/evoresearch stop · stop research safely, keeping Pi open",
  "Outside the panel, input goes to your ordinary Pi session. Esc returns there.",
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
export function researchSummary(s: Snapshot): string[] {
  const active = s.workers.filter(
    (w) => !TERMINAL_WORKERS.has(w.status),
  ).length;
  const running = s.evaluations.filter((e) =>
    ["running", "starting", "unknown"].includes(e.status),
  ).length;
  return [
    "LLM " +
      (s.llm.active ?? "?") +
      "/" +
      s.llm.limit +
      " · " +
      (s.llm.queued ?? "?") +
      " queued",
    "Workers " +
      active +
      (s.research.limits.max_concurrent_workers === null
        ? ""
        : "/" + s.research.limits.max_concurrent_workers) +
      " · experiments " +
      running,
    s.research.status +
      (s.research.pause_reason ? " (" + s.research.pause_reason + ")" : "") +
      " · proposals " +
      s.research.worker_launches +
      (s.research.limits.max_proposals === null
        ? ""
        : "/" + s.research.limits.max_proposals),
    "Research " +
      s.research.research_id +
      " · refreshes " +
      s.research.researcher_refresh_count +
      " · " +
      (s.research.config.effective.roles.researcher.model ??
        s.research.config.pi_model_defaults.model ??
        "/evoresearch view"),
  ];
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
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let attachment = 0;
  let currentContext: ExtensionCommandContext | undefined;
  let panel: ResearchPanel | undefined;
  const clear = () => {
    panel?.dispose();
    panel = undefined;
    attachment++;
    if (timer) clearInterval(timer);
    timer = undefined;
    currentContext?.ui.setWidget("evoresearch", undefined);
    currentContext?.ui.setStatus("evoresearch", undefined);
    currentContext = undefined;
  };
  const update = async () => {
    if (!connection || !currentContext || polling) return;
    polling = true;
    const generation = attachment,
      activeConnection = connection,
      ctx = currentContext;
    try {
      const data = await snapshot(activeConnection);
      if (generation !== attachment) return;
      ctx.ui.setWidget("evoresearch", researchSummary(data));
      ctx.ui.setStatus("evoresearch", data.research.status);
    } catch {
      if (generation !== attachment) return;
      ctx.ui.setStatus("evoresearch", "disconnected · /evoresearch start");
    } finally {
      polling = false;
      if (generation !== attachment && connection) void update();
    }
  };
  const attach = async (value: Connection, ctx: ExtensionCommandContext) => {
    clear();
    connection = value;
    selection.connection = value;
    currentContext = ctx;
    const generation = attachment;
    await update();
    if (generation !== attachment) return false;
    timer = setInterval(() => void update(), 3000);
    timer.unref();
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
          ctx.ui,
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
      try {
        await shutdownOwnedResearches();
      } finally {
        await closeHistoryViewers();
      }
    }
  });
  pi.registerCommand("evoresearch", {
    description:
      "Population research: task files, experiments and native agent conversations",
    getArgumentCompletions: (prefix) => {
      const items = COMMANDS.filter((name) => name.startsWith(prefix)).map(
        (name) => ({ value: name, label: name }),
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
            ctx.ui.notify("Task checks passed: " + path, "info");
          } else {
            const active = checked.project.find(
              (record) => record.owner !== "stopped",
            );
            if (active)
              throw new Error(
                "This Git project already has a running research: " +
                  active.research.research_id +
                  ". Stop it in its owning Pi before starting another.",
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
                  thinking: pi.getThinkingLevel(),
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
        if (!connection && (action === "view" || action === "dashboard")) {
          const saved = await latestProjectResearch(statePath(), ctx.cwd);
          if (!saved)
            throw new Error("No saved research exists for this Git project.");
          await attach(await openHistoryViewer(statePath(), saved), ctx);
        }
        if (!connection)
          throw new Error("No research selected. Use /evoresearch start.");
        if (!currentContext && !(await attach(connection, ctx))) return;
        if (action === "stop") {
          if (rest.length)
            throw new Error("Use /evoresearch stop without arguments.");
          if (connection.readOnly) {
            ctx.ui.notify(
              "Viewing saved research; no running research to stop.",
              "info",
            );
            return;
          }
          await stopOwnedResearch(statePath(), connection.research.research_id);
          await attach(
            await openHistoryViewer(
              statePath(),
              connection.research.research_id,
            ),
            ctx,
          );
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
          const url = dashboardUrl(connection);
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
              "This research is stopped. Use /evoresearch start to load saved progress.",
            );
          requireNoArguments(action, rest);
          if (action === "resume") {
            const path = researchFile(ctx.cwd);
            const task = await parseTask(path);
            const current = (await snapshot(connection)).research;
            const frozen = researchTask(current);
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
          await update();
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

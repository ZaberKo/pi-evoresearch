import { resolve } from "node:path";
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
  connectResearch,
  command,
  snapshot,
  dashboardUrl,
  listResearches,
  reloadConfig,
  syncPiDefaults,
  updateBudget,
  type Connection,
} from "./client.js";
import { resolveConfig } from "./config/index.js";
import runtimeBridge, {
  hasRuntimeBinding,
} from "./delegation/runtime-bridge.js";
import { shutdownOwnedResearches } from "./supervisor/embedded.js";
import { ResearchPanel } from "./ui/panel.js";
export { ResearchPanel } from "./ui/panel.js";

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
  "resume",
  "budget",
];
const HELP = [
  "/evoresearch check <task.md> · validate the task",
  "/evoresearch start <task.md> · start a research",
  "/evoresearch attach <research-id> · connect or recover",
  "/evoresearch view · population and background sessions",
  "/evoresearch dashboard · open the local browser",
  "/evoresearch config [reload [--global]] · inspect or reload framework settings",
  "/evoresearch compact [researcher] · compact Researcher when idle",
  "/evoresearch pause | resume · stop or resume new proposals",
  "/evoresearch budget <task.md> · explicitly update task limits",
  "/evoresearch detach · leave background work running",
  "Outside the panel, input goes to your ordinary Pi session. Esc returns there.",
].join("\n");
export function parseArguments(text: string): string[] {
  const parts: string[] = [];
  let current = "",
    quote = "",
    escaped = false,
    started = false;
  for (const character of text) {
    if (escaped) {
      current += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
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
      (s.research.limits.max_workers === null
        ? ""
        : "/" + s.research.limits.max_workers) +
      " · experiments " +
      running,
    s.research.status +
      (s.research.pause_reason ? " (" + s.research.pause_reason + ")" : "") +
      " · proposals " +
      s.research.accepted_proposals +
      (s.research.limits.max_proposals === null
        ? ""
        : "/" + s.research.limits.max_proposals),
    "Research " +
      s.research.research_id +
      " · " +
      (s.research.role_models?.["researcher:" + s.research.researcher_epoch]
        ?.model ?? "/evoresearch view"),
  ];
}
export default function evoresearch(pi: ExtensionAPI) {
  runtimeBridge(pi);
  if (hasRuntimeBinding()) return;
  let connection: Connection | null = null;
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
      ctx.ui.setStatus("evoresearch", "disconnected · /evoresearch attach");
    } finally {
      polling = false;
      if (generation !== attachment && connection) void update();
    }
  };
  const attach = async (value: Connection, ctx: ExtensionCommandContext) => {
    clear();
    connection = value;
    currentContext = ctx;
    if (ctx.model)
      syncPiDefaults(value, {
        model: ctx.model.provider + "/" + ctx.model.id,
        thinking: pi.getThinkingLevel(),
      });
    const generation = attachment;
    await update();
    if (generation !== attachment) return;
    timer = setInterval(() => void update(), 3000);
    timer.unref();
  };
  pi.on("model_select", async (event, ctx) => {
    if (!connection) return;
    try {
      syncPiDefaults(connection, {
        model: event.model.provider + "/" + event.model.id,
        thinking: pi.getThinkingLevel(),
      });
      await update();
    } catch (error) {
      ctx.ui.notify(
        "Cannot synchronize research model: " + String(error),
        "error",
      );
    }
  });
  pi.on("thinking_level_select", (event, ctx) => {
    if (!connection || !ctx.model) return;
    try {
      syncPiDefaults(connection, {
        model: ctx.model.provider + "/" + ctx.model.id,
        thinking: event.level,
      });
    } catch (error) {
      ctx.ui.notify(
        "Cannot synchronize research thinking level: " + String(error),
        "error",
      );
    }
  });
  pi.on("session_shutdown", async (event) => {
    clear();
    connection = null;
    if (event.reason === "quit") await shutdownOwnedResearches();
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
          if (rest.length !== 1 || !rest[0])
            throw new Error(
              "Provide one task Markdown path; quote paths with spaces.",
            );
          const path = resolve(ctx.cwd, rest[0]);
          if (action === "check") {
            await checkTask(path);
            ctx.ui.notify("Task checks passed: " + path, "info");
          } else {
            await attach(
              await startResearch(path, {
                model: ctx.model
                  ? ctx.model.provider + "/" + ctx.model.id
                  : undefined,
                thinking: pi.getThinkingLevel(),
              }),
              ctx,
            );
            ctx.ui.notify(
              "Research started: " + connection!.research.research_id,
              "info",
            );
          }
          return;
        }
        if (action === "attach") {
          if (rest.length > 1) throw new Error("Provide one research ID.");
          if (!rest[0]) {
            const researches = await listResearches();
            ctx.ui.notify(
              "Use /evoresearch attach <research-id>\n" +
                researches
                  .map(
                    (research) =>
                      research.research_id + " · " + research.status,
                  )
                  .join("\n"),
              "info",
            );
            return;
          }
          await attach(await connectResearch(rest[0]), ctx);
          return;
        }
        if (action === "detach") {
          clear();
          connection = null;
          ctx.ui.notify("Disconnected. Background research continues.", "info");
          return;
        }
        if (action === "config" && !connection && rest.length === 0) {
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
        if (!connection)
          throw new Error(
            "No research attached. Use /evoresearch attach <research-id>.",
          );
        if (action === "view") {
          if (!ctx.hasUI)
            throw new Error(
              "The research panel requires interactive Pi. Use the dashboard or CLI in headless mode.",
            );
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
          );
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
          if (rest.length) throw new Error("This command takes no arguments.");
          await command(connection, action);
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
        if (action === "budget") {
          if (rest.length !== 1 || !rest[0])
            throw new Error(
              "Provide the task Markdown path containing the revised limits.",
            );
          await updateBudget(connection, resolve(ctx.cwd, rest[0]));
          await update();
          return;
        }
        if (action === "config") {
          if (!rest.length) {
            const research = (await snapshot(connection)).research;
            ctx.ui.notify(
              JSON.stringify(
                {
                  ...research.config,
                  pi_defaults: research.launch_defaults ?? {},
                  actual_role_models: research.role_models ?? {},
                },
                null,
                2,
              ),
              "info",
            );
            return;
          }
          if (
            rest[0] !== "reload" ||
            rest.length > 2 ||
            (rest[1] !== undefined && rest[1] !== "--global")
          )
            throw new Error(
              "Use config, config reload, or config reload --global.",
            );
          await reloadConfig(connection, rest[1] === "--global");
          await update();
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

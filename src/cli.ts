#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  checkTask,
  startResearch,
  connectResearch,
  listResearches,
  snapshot,
  command,
  dashboardUrl,
  reloadConfig,
  updateBudget,
} from "./client.js";
import { errorMessage } from "./util.js";
import { shutdownOwnedResearches } from "./supervisor/embedded.js";
let closing: Promise<void> | undefined;
function closeForeground() {
  closing ??= shutdownOwnedResearches();
  void closing.catch((error) => {
    process.stderr.write(errorMessage(error) + "\n");
  });
}
export async function runCli(argv: string[] = process.argv.slice(2)) {
  const [action, ...args] = argv;
  if (!action || action === "help" || action === "--help") {
    process.stdout.write(
      "evoresearch check <task.md>\nevoresearch start <task.md>\nevoresearch list\nevoresearch attach|status|dashboard|pause|resume [research-id]\nevoresearch message <research-id> <queue|steer> <text>\nevoresearch compact <research-id> [researcher]\nevoresearch config <research-id> [reload] [--global]\nevoresearch budget <research-id> <task.md>\n",
    );
    return;
  }
  const known = [
    "check",
    "start",
    "list",
    "attach",
    "status",
    "dashboard",
    "pause",
    "resume",
    "message",
    "compact",
    "config",
    "budget",
  ];
  if (!known.includes(action)) throw new Error("Unknown command: " + action);
  // Argument errors must never attach to or start research.
  if (action === "check" && args.length !== 1)
    throw new Error("Exactly one task path is required");
  if (action === "list" && args.length)
    throw new Error("list does not take arguments");
  if (
    ["start", "attach", "status", "dashboard", "pause", "resume"].includes(
      action,
    ) &&
    args.length > 1
  )
    throw new Error("Unexpected arguments for " + action);
  if (
    action === "message" &&
    (!args[0] ||
      !["queue", "steer"].includes(args[1] ?? "") ||
      !args.slice(2).join(" ").trim())
  )
    throw new Error("Specify research-id, queue|steer and message text");
  if (
    action === "compact" &&
    (!args[0] ||
      args.length > 2 ||
      (args[1] !== undefined && args[1] !== "researcher"))
  )
    throw new Error(
      "Specify research-id and optional researcher; Worker compaction is automatic",
    );
  if (
    action === "config" &&
    (!args[0] ||
      args.length > 3 ||
      (args[1] !== undefined && args[1] !== "reload") ||
      (args[2] !== undefined && args[2] !== "--global"))
  )
    throw new Error("Use config <research-id> [reload] [--global]");
  if (action === "budget" && args.length !== 2)
    throw new Error("Specify research-id and the revised task Markdown path");
  if (action === "check") {
    const t = await checkTask(args[0]!);
    process.stdout.write(
      JSON.stringify(
        {
          title: t.title,
          repo: t.repo,
          base_commit: t.base_commit,
          primary: t.primary,
          limits: t.limits,
        },
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (action === "list") {
    process.stdout.write(
      JSON.stringify(
        listResearches().map((s) => ({
          research_id: s.research_id,
          title: s.task.title,
          status: s.status,
          directory: s.directory,
        })),
        null,
        2,
      ) + "\n",
    );
    return;
  }
  if (["start", "attach"].includes(action))
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const)
      process.once(signal, closeForeground);
  const connection =
    action === "start"
      ? await startResearch(args[0] ?? "research.md")
      : await connectResearch(args[0], { startIfNeeded: action === "attach" });
  let result: unknown;
  switch (action) {
    case "start":
    case "attach":
    case "dashboard":
      result = {
        research_id: connection.research.research_id,
        dashboard: dashboardUrl(connection),
      };
      break;
    case "status":
      result = await snapshot(connection);
      break;
    case "pause":
    case "resume":
      result = await command(connection, action);
      break;
    case "message":
      result = await command(connection, "message", {
        mode: args[1],
        text: args.slice(2).join(" "),
      });
      break;
    case "compact":
      result = await command(connection, "compact", {
        target: args[1] ?? "researcher",
      });
      break;
    case "config":
      result =
        args[1] === "reload"
          ? await reloadConfig(connection, args.includes("--global"))
          : connection.research.config;
      break;
    case "budget":
      result = await updateBudget(connection, args[1]!);
      break;
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
let direct = false;
try {
  direct =
    !!process.argv[1] &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch {}
if (direct)
  runCli().catch((error) => {
    process.stderr.write(errorMessage(error) + "\n");
    process.exitCode = 1;
  });

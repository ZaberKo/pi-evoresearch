import { experimentRelativePath } from "../worker-paths.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve, relative, join, basename, sep } from "node:path";
import {
  parseFrontmatter,
  type ExtensionFactory,
  type ToolCallEvent,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Role, Research, Worker } from "../protocol/index.js";
import { safePath } from "../git.js";
import { inside, errorMessage } from "../util.js";
import { probeChildBridgeDiscovery } from "../delegation/capabilities.js";

/**
 * Tools the Reviewer may call. `bash` is included for read-only inspection and
 * inline smoke tests; a worktree left modified is caught when the feedback is
 * accepted ("Candidate changed during review"). Formal experiments
 * (`evaluation: true`) are rejected separately for every non-Worker role.
 */
const REVIEWER_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "list_completed_workers",
  "get_worker",
  "get_result_frontier",
  "Agent",
  "get_subagent_result",
  "list_subagents",
  "steer_subagent",
  "stop_subagent",
]);
const RESEARCH_MUTATIONS = new Set([
  "launch_worker",
  "request_review",
  "complete_worker",
  "refresh_researcher",
]);
export interface GuardOptions {
  ownerSessionId?: () => string | null;
  workerNow?: () => Worker | undefined;
  activeHelpers?: () => number;
  agentDir?: string;
  configRoot?: string;
  bridgeEntry?: string;
  closing?: () => boolean;
}
/** Inspect the documented agent Markdown layer without importing private plugin modules. */
function checkAssistantProfile(
  type: string,
  cwd: string,
  agentDir?: string,
): void {
  let selected: Record<string, unknown> | undefined;
  for (const directory of [
    agentDir ? join(agentDir, "agents") : null,
    join(cwd, ".agents", "agents"),
    join(cwd, ".pi", "agents"),
  ]) {
    if (!directory || !existsSync(directory)) continue;
    for (const file of readdirSync(directory).filter((name) =>
      name.endsWith(".md"),
    )) {
      const fm = parseFrontmatter<Record<string, unknown>>(
        readFileSync(join(directory, file), "utf8").replace(/^\uFEFF/, ""),
      ).frontmatter;
      const name =
        typeof fm.name === "string" && fm.name.trim()
          ? fm.name.trim()
          : basename(file, ".md");
      if (name.toLowerCase() === type.toLowerCase()) selected = fm;
    }
  }
  if (!selected) return;
  const extensions = selected.extensions ?? selected.inherit_extensions;
  if (extensions !== undefined && extensions !== true && extensions !== "true")
    throw new Error(
      "This assistant profile restricts extension loading. Research assistants must inherit the installed evoresearch bridge.",
    );
  if (selected.isolated === true || selected.isolation === "worktree")
    throw new Error(
      "The selected profile isolates the assistant from the verified research runtime.",
    );
  if (selected.exclude_extensions !== undefined)
    throw new Error(
      "Assistant extension exclusions need explicit bridge discovery verification.",
    );
}
export function roleGuard(
  role: Role,
  research: Research,
  worker: Worker | undefined,
  bridgeAvailable: boolean,
  options: GuardOptions = {},
) {
  return async (event: ToolCallEvent, ctx: ExtensionContext) => {
    try {
      const current = options.workerNow?.() ?? worker;
      const owner = options.ownerSessionId?.();
      const helper = !!owner && ctx.sessionManager.getSessionId() !== owner;
      if (
        options.closing?.() &&
        !["get_subagent_result", "list_subagents", "stop_subagent"].includes(
          event.toolName,
        )
      )
        throw new Error(
          "This role is closing its recorded result or handoff; no further actions are accepted.",
        );
      if (helper && RESEARCH_MUTATIONS.has(event.toolName))
        throw new Error(
          "Ordinary assistants do not receive research lifecycle authority.",
        );
      if (
        ["Agent", "SubagentWorkflow"].includes(event.toolName) &&
        options.bridgeEntry &&
        !(
          await probeChildBridgeDiscovery(
            ctx.cwd,
            options.bridgeEntry,
            options.agentDir,
          )
        ).available
      )
        throw new Error(
          "This assistant working directory cannot discover the evoresearch bridge. Install evoresearch globally in Pi or enable it in this worktree’s project settings before delegating.",
        );
      if (event.toolName === "Agent") {
        if (!bridgeAvailable)
          throw new Error(
            "Research assistants require evoresearch in public Pi resource discovery; parent-only -e loading does not propagate the bridge.",
          );
        const input = event.input as Record<string, unknown>;
        if (
          input.isolated === true ||
          input.isolation === "worktree" ||
          input.schedule
        )
          throw new Error(
            "Detached schedules and isolated assistant runtimes are not covered by this research bridge.",
          );
        if (typeof input.subagent_type === "string")
          checkAssistantProfile(
            input.subagent_type,
            options.configRoot ?? ctx.cwd,
            options.agentDir,
          );
      }
      // Accepted boundary: Workflow gates use the plugin's pi.exec, outside
      // ProcessGuard. A gate may outlive a SIGKILL of the host Pi process.
      // Keep native execution; do not add an exec wrapper solely for this case.
      if (
        event.toolName === "SubagentWorkflow" &&
        (role === "reviewer" || !bridgeAvailable)
      )
        throw new Error(
          "Reviewer cannot use scripted workflows with uncontrolled shell gates; other roles require a verified research runtime bridge.",
        );
      if (role === "reviewer" && !REVIEWER_TOOLS.has(event.toolName))
        throw new Error(
          "Reviewer cannot edit files or change research state. Inspect with read tools or read-only shell commands and leave the worktree unchanged.",
        );
      if (
        role === "worker" &&
        current &&
        [
          "reviewing",
          "evaluating",
          "completed",
          "needs_decision",
          "failed",
        ].includes(current.status) &&
        ["write", "edit", "bash", "Agent", "SubagentWorkflow"].includes(
          event.toolName,
        )
      )
        throw new Error(
          "Worker code is frozen during review/execution or after closure.",
        );
      if (
        ["request_review", "complete_worker"].includes(event.toolName) &&
        (options.activeHelpers?.() ?? 0) > 0
      )
        throw new Error(
          "Wait for active assistants to finish before freezing code or completing the experiment.",
        );
      if (["write", "edit"].includes(event.toolName)) {
        const input = event.input as { path?: string };
        if (!input.path) throw new Error("Missing edit path");
        if (role === "researcher") {
          const path = await safePath(
            research.directory,
            resolve(ctx.cwd, input.path),
            false,
          );
          if (inside(resolve(research.directory, "worktrees"), path))
            throw new Error("Researcher cannot edit Worker worktrees");
        } else if (current) {
          const path = await safePath(
            current.worktree_path,
            resolve(ctx.cwd, input.path),
            false,
          );
          const rel = relative(current.worktree_path, path)
            .split(sep)
            .join("/");
          const ownRecord = rel.startsWith(
            experimentRelativePath(current) + "/",
          );
          if (rel.startsWith(".evoresearch/"))
            throw new Error("Research state cannot be edited");
          if (
            /^evo-(?:[a-z2-7]{12}|baseline-[0-9a-f]{7})\//.test(rel) &&
            !ownRecord
          )
            throw new Error("Ancestor records are immutable");
        }
      }
      if (event.toolName === "bash") {
        const full =
          (event.input as { evaluation?: boolean }).evaluation === true;
        if (full && (role !== "worker" || helper))
          throw new Error(
            "The owning Worker must execute the formal experiment through its ordinary tracked bash tool.",
          );
        if (full && (options.activeHelpers?.() ?? 0) > 0)
          throw new Error(
            "Wait for assistants before starting the full experiment.",
          );
      }
    } catch (error) {
      return { block: true as const, reason: errorMessage(error) };
    }
  };
}
export function guardExtension(
  guard: ReturnType<typeof roleGuard>,
): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", guard);
  };
}

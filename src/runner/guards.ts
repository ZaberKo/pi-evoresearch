import {
  experimentRelativePath,
  isResearchRecordPath,
} from "../worker-paths.js";
import { resolve, relative, sep } from "node:path";
import {
  type ExtensionFactory,
  type ToolCallEvent,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TERMINAL_WORKERS,
  type Role,
  type Research,
  type Worker,
} from "../protocol/index.js";
import { safePath } from "../git.js";
import { inside, errorMessage } from "../util.js";
import { REVIEWER_HELPER_TOOLS } from "../roles/tools.js";

/**
 * Tools the Reviewer may call. `bash` is included for read-only inspection and
 * inline smoke tests; a worktree left modified is caught when the feedback is
 * accepted ("Implementation changed during review"). Formal experiments
 * (`evaluation: true`) are rejected separately for every non-Worker role.
 */
const REVIEWER_TOOLS = new Set([
  ...REVIEWER_HELPER_TOOLS,
  "approve_review",
  "request_changes",
]);
const RESEARCH_MUTATIONS = new Set([
  "launch_worker",
  "stop_worker",
  "request_review",
  "complete_worker",
  "refresh_researcher",
  "approve_review",
  "request_changes",
]);
// Check both at tool admission and again when a sequential call executes.
export function requireFinishedTasks(
  tool: string,
  activeHelpers: number,
  backgroundPending: boolean,
) {
  if (activeHelpers > 0)
    throw new Error(`Wait for subagents to finish before calling ${tool}.`);
  if (backgroundPending)
    throw new Error(
      `Before calling ${tool}, collect the final status of all background tasks. Wait for completion notices or use bash_job get. Use bash_job stop to cancel active tasks.`,
    );
}

export interface GuardOptions {
  ownerSessionId?: () => string | null;
  workerNow?: () => Worker | undefined;
  activeHelpers?: () => number;
  waitToolName?: () => string | null;
  activeBackgroundJobs?: () => number;
  pendingBackgroundResults?: () => boolean;
  pendingEvaluation?: () => boolean;
  closing?: () => boolean;
}
export function roleGuard(
  role: Role,
  research: Research,
  worker: Worker | undefined,
  options: GuardOptions = {},
) {
  return async (event: ToolCallEvent, ctx: ExtensionContext) => {
    try {
      const current = options.workerNow?.() ?? worker;
      const owner = options.ownerSessionId?.();
      const helper = !!owner && ctx.sessionManager.getSessionId() !== owner;
      if (
        helper &&
        role === "worker" &&
        current?.worktree_path &&
        !inside(resolve(current.worktree_path), resolve(ctx.cwd))
      )
        throw new Error(
          "Worker subagents must run inside their owning Worker's worktree. Read explicitly permitted external inputs by path.",
        );
      if (
        options.closing?.() &&
        !(
          event.toolName === "subagent_status" ||
          event.toolName === "subagent_stop" ||
          (event.toolName === "subagent" &&
            ["status", "stop", "interrupt"].includes(
              String((event.input as Record<string, unknown>).action),
            ))
        )
      )
        throw new Error(
          "Your result or handoff has been submitted; no further actions are accepted.",
        );
      if (
        role === "worker" &&
        ["list_workers", "get_worker", "get_result_frontier"].includes(
          event.toolName,
        )
      )
        throw new Error(
          "Worker tasks use their own worktree and execution results, not research population queries.",
        );
      if (helper && RESEARCH_MUTATIONS.has(event.toolName))
        throw new Error(
          "This tool is reserved for the supervising research role. Complete your delegated task and return your findings to it.",
        );
      if (role === "reviewer") {
        // pi-subagents calls this check before launching a workflow child.
        if (event.toolName === "subagent_launch" && event.parentToolCallId) {
          const { commands, output } = event.input as {
            commands?: unknown[];
            output?: string;
          };
          if (commands?.length || output !== undefined)
            throw new Error(
              "Reviewer workflow children must be read-only. Omit verification commands and output files from the child launch.",
            );
        } else if (
          !REVIEWER_TOOLS.has(event.toolName) &&
          event.toolName !== options.waitToolName?.() &&
          // This internal result protocol is added for helpers with outputSchema.
          !(helper && event.toolName === "structured_output")
        )
          throw new Error(
            "Reviewer cannot use this tool: it cannot edit files or change research state. Inspect with read, search, shell, query, web or subagent tools and leave the worktree unchanged.",
          );
      }
      if (
        role === "worker" &&
        current &&
        (event.toolName.startsWith("subagent_") ||
          [
            "write",
            "edit",
            "bash",
            "powershell",
            "background_bash",
            "subagent",
          ].includes(event.toolName))
      ) {
        if (
          TERMINAL_WORKERS.has(current.status) ||
          current.status === "cancelling"
        )
          throw new Error(
            `${event.toolName} is unavailable. Worker status: ${current.status}.`,
          );
        if (current.status === "reviewing")
          throw new Error(
            `${event.toolName} is unavailable while the code is frozen for review. Wait for the Reviewer's decision.`,
          );
        if (current.status === "evaluating" || options.pendingEvaluation?.())
          throw new Error(
            `${event.toolName} is unavailable while the code is frozen for an experiment. Inspect logs with an available read-only file tool. Use bash_job to check or stop the task. Wait for the final status before editing.`,
          );
      }
      // A helper can have a different set of Pi tools from its parent.
      if (event.toolName === "powershell")
        throw new Error(
          "The powershell tool is disabled in research sessions. Use bash to run commands.",
        );
      const formal =
        event.toolName === "background_bash" &&
        (event.input as { evaluation?: boolean }).evaluation === true;
      if (formal && (role !== "worker" || helper))
        throw new Error(
          "Only the owning Worker can run formal experiments through background_bash({command, evaluation: true}).",
        );
      if (
        formal ||
        ["request_review", "complete_worker", "refresh_researcher"].includes(
          event.toolName,
        )
      )
        requireFinishedTasks(
          formal ? "background_bash with evaluation: true" : event.toolName,
          event.toolName === "refresh_researcher"
            ? 0
            : (options.activeHelpers?.() ?? 0),
          (options.activeBackgroundJobs?.() ?? 0) > 0 ||
            !!options.pendingBackgroundResults?.(),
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
          if (isResearchRecordPath(rel) && !ownRecord)
            throw new Error("Ancestor records are immutable");
        }
      }
      if (
        event.toolName === "bash" &&
        (event.input as { evaluation?: unknown }).evaluation !== undefined
      )
        throw new Error(
          "bash does not accept evaluation. Only the owning Worker can run formal experiments through background_bash({command, evaluation: true}).",
        );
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

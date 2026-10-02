import type {
  SessionManager,
  SessionEntry,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import type { ResearchUsage } from "../protocol/index.js";

export type UsageSession = Pick<
  SessionManager,
  "getEntries" | "getSessionId" | "getSessionFile"
>;

export const usageScopeType = "evoresearch.usage_scope";
export const helperSessionType = "evoresearch.helper_session";
export const helperToolUsageType = "evoresearch.helper_tool_usage";

/** Pi folds nested tool usage into the outer result without per-call usage.
 * Retain the exact helper aggregate to subtract when counting helper files.
 * Observe final execution events; do not alter upstream results or Pi totals.
 */
export function researchToolUsage(pi: ExtensionAPI): void {
  const roots = new Map<string, string>();
  pi.on("tool_execution_start", (event) => {
    roots.set(
      event.toolCallId,
      event.parentToolCallId
        ? (roots.get(event.parentToolCallId) ?? event.parentToolCallId)
        : event.toolCallId,
    );
  });
  pi.on("tool_execution_end", (event) => {
    if (event.toolName === "subagent" || event.toolName === "bg_wait") {
      const usage = (event.result as { usage?: Usage } | undefined)?.usage;
      if (usage)
        pi.appendEntry(helperToolUsageType, {
          tool_call_id: roots.get(event.toolCallId) ?? event.toolCallId,
          usage,
        });
    }
    roots.delete(event.toolCallId);
  });
  pi.on("agent_end", () => {
    roots.clear();
  });
  pi.on("session_start", () => {
    roots.clear();
  });
}

/** Branches copy earlier entries. The session identity marks where new work begins. */
export function hasUsageScope(manager: UsageSession): boolean {
  return manager
    .getEntries()
    .some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === usageScopeType &&
        (entry.data as { session_id?: string } | undefined)?.session_id ===
          manager.getSessionId(),
    );
}
export function emptyUsage(): ResearchUsage {
  return {
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    total_tokens: 0,
    cache_hit_rate: null,
    incomplete: false,
  };
}
export function addUsage(
  total: ResearchUsage,
  usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">,
): void {
  const values = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  if (!values.every((value) => Number.isFinite(value) && value >= 0)) {
    total.incomplete = true;
    return;
  }
  total.input += usage.input;
  total.output += usage.output;
  total.cache_read += usage.cacheRead;
  total.cache_write += usage.cacheWrite;
  total.total_tokens =
    total.input + total.output + total.cache_read + total.cache_write;
  const prompt = total.input + total.cache_read + total.cache_write;
  total.cache_hit_rate = prompt ? total.cache_read / prompt : null;
}

/** Count native usage, including tools, excluding copied history and helper aggregates. */
export function sessionUsage(
  sessionId: string,
  entries: readonly SessionEntry[],
) {
  const usage = emptyUsage();
  const helpers = new Set<string>();
  const helperUsage = new Map<string, ResearchUsage>();
  let own = false;
  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === usageScopeType &&
      (entry.data as { session_id?: string } | undefined)?.session_id ===
        sessionId
    )
      own = true;
    if (!own) continue;
    if (entry.type === "custom" && entry.customType === helperToolUsageType) {
      const data = entry.data as {
        tool_call_id: string;
        usage: Usage;
      };
      const subtotal = helperUsage.get(data.tool_call_id) ?? emptyUsage();
      addUsage(subtotal, data.usage);
      helperUsage.set(data.tool_call_id, subtotal);
    }
    if (entry.type === "custom" && entry.customType === helperSessionType) {
      const path = (entry.data as { file_path?: unknown } | undefined)
        ?.file_path;
      if (typeof path === "string") helpers.add(path);
    }
    if (
      entry.type === "usage" ||
      entry.type === "compaction" ||
      entry.type === "branch_summary"
    ) {
      if (entry.usage) addUsage(usage, entry.usage);
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      addUsage(usage, entry.message.usage);
    } else if (
      entry.type === "message" &&
      entry.message.role === "toolResult"
    ) {
      const recorded = entry.message.usage;
      const excluded =
        helperUsage.get(entry.message.toolCallId) ?? emptyUsage();
      helperUsage.delete(entry.message.toolCallId);
      if (!recorded) continue;
      usage.incomplete ||= excluded.incomplete;
      addUsage(usage, {
        input: recorded.input - excluded.input,
        output: recorded.output - excluded.output,
        cacheRead: recorded.cacheRead - excluded.cache_read,
        cacheWrite: recorded.cacheWrite - excluded.cache_write,
      });
    }
  }
  usage.incomplete = !own || usage.incomplete;
  return { usage, helpers: [...helpers] };
}

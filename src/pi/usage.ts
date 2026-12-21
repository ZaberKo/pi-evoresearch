import { SUBAGENT_RUN_TOOLS } from "../roles/tools.js";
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
export function researchToolUsage(
  pi: ExtensionAPI,
  waitToolName: () => string | null,
): void {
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
    if (
      SUBAGENT_RUN_TOOLS.has(event.toolName) ||
      event.toolName === waitToolName()
    ) {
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

/** Mark this session's accounting scope, independently of context compactions. */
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

/** Accounting data only; these records are not native conversation entries. */
export type UsageRecord = { timestamp: string } & (
  | { kind: "scope" }
  | { kind: "usage"; usage: Usage }
  | { kind: "helper_session"; path: string }
  | { kind: "helper_usage"; toolCallId: string; usage: Usage }
  | { kind: "tool_result"; toolCallId: string; usage: Usage | undefined }
);

/** Extract the fields needed for totals without manufacturing empty message bodies. */
export function sessionUsageRecords(
  sessionId: string,
  entries: readonly SessionEntry[],
): UsageRecord[] {
  const records: UsageRecord[] = [];
  let own = false;
  for (const entry of entries) {
    const timestamp = entry.timestamp;
    if (
      entry.type === "custom" &&
      entry.customType === usageScopeType &&
      (entry.data as { session_id?: string } | undefined)?.session_id ===
        sessionId
    ) {
      own = true;
      records.push({ kind: "scope", timestamp });
    }
    if (!own) continue;
    if (entry.type === "custom" && entry.customType === helperToolUsageType) {
      const data = entry.data as { tool_call_id: string; usage: Usage };
      records.push({
        kind: "helper_usage",
        timestamp,
        toolCallId: data.tool_call_id,
        usage: data.usage,
      });
    } else if (
      entry.type === "custom" &&
      entry.customType === helperSessionType
    ) {
      const path = (entry.data as { file_path?: unknown } | undefined)
        ?.file_path;
      if (typeof path === "string")
        records.push({ kind: "helper_session", timestamp, path });
    } else if (
      entry.type === "usage" ||
      entry.type === "compaction" ||
      entry.type === "branch_summary"
    ) {
      if (entry.usage)
        records.push({ kind: "usage", timestamp, usage: entry.usage });
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      records.push({ kind: "usage", timestamp, usage: entry.message.usage });
    } else if (
      entry.type === "message" &&
      entry.message.role === "toolResult"
    ) {
      records.push({
        kind: "tool_result",
        timestamp,
        toolCallId: entry.message.toolCallId,
        usage: entry.message.usage,
      });
    }
  }
  return records;
}

/** Count usage, excluding helper aggregates also counted from their own sessions. */
export function usageFromRecords(records: readonly UsageRecord[]) {
  const usage = emptyUsage();
  const helpers = new Set<string>();
  const helperUsage = new Map<string, ResearchUsage>();
  let own = false;
  for (const record of records) {
    switch (record.kind) {
      case "scope":
        own = true;
        break;
      case "helper_session":
        helpers.add(record.path);
        break;
      case "helper_usage": {
        const subtotal = helperUsage.get(record.toolCallId) ?? emptyUsage();
        addUsage(subtotal, record.usage);
        helperUsage.set(record.toolCallId, subtotal);
        break;
      }
      case "usage":
        addUsage(usage, record.usage);
        break;
      case "tool_result": {
        const recorded = record.usage;
        const excluded = helperUsage.get(record.toolCallId) ?? emptyUsage();
        helperUsage.delete(record.toolCallId);
        if (!recorded) break;
        usage.incomplete ||= excluded.incomplete;
        addUsage(usage, {
          input: recorded.input - excluded.input,
          output: recorded.output - excluded.output,
          cacheRead: recorded.cacheRead - excluded.cache_read,
          cacheWrite: recorded.cacheWrite - excluded.cache_write,
        });
        break;
      }
    }
  }
  usage.incomplete = !own || usage.incomplete;
  return { usage, helpers: [...helpers] };
}

/** Count scoped native usage, including tools, without duplicating helper aggregates. */
export function sessionUsage(
  sessionId: string,
  entries: readonly SessionEntry[],
) {
  return usageFromRecords(sessionUsageRecords(sessionId, entries));
}

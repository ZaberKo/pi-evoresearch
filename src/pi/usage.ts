import type {
  SessionManager,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import type { ResearchUsage } from "../protocol/index.js";

export type UsageSession = Pick<
  SessionManager,
  "getEntries" | "getSessionId" | "getSessionFile"
>;

export const usageScopeType = "evoresearch.usage_scope";
export const helperSessionType = "evoresearch.helper_session";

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

/** Like Pi's getSessionStats, count recorded usage, including compacted history.
 * Helpers are read from their own sessions: upstream tool-result usage is a
 * repeated aggregate, so it must not also be counted here.
 */
export function sessionUsage(
  sessionId: string,
  entries: readonly SessionEntry[],
) {
  const usage = emptyUsage();
  const helpers = new Set<string>();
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
    }
  }
  usage.incomplete = !own || usage.incomplete;
  return { usage, helpers: [...helpers] };
}

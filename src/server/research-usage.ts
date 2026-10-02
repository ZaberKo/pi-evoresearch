import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  readSessionEvidence,
  ownSessionEntries,
} from "../pi/session-evidence.js";
import {
  addUsage,
  emptyUsage,
  sessionUsage,
  usageScopeType,
  helperSessionType,
  helperToolUsageType,
  type UsageSession,
} from "../pi/usage.js";

/** Retain accounting records, not entire prompts, tool output or summaries. */
function accountingEntries(
  sessionId: string,
  entries: readonly SessionEntry[],
): SessionEntry[] {
  return ownSessionEntries(sessionId, entries).flatMap(
    (entry): SessionEntry[] => {
      if (
        entry.type === "custom" &&
        [usageScopeType, helperSessionType, helperToolUsageType].includes(
          entry.customType,
        )
      )
        return [entry];
      if (entry.type === "usage") return [entry];
      if (
        (entry.type === "compaction" || entry.type === "branch_summary") &&
        entry.usage
      )
        return [{ ...entry, summary: "" }];
      if (
        entry.type === "message" &&
        (entry.message.role === "assistant" ||
          entry.message.role === "toolResult")
      )
        return [{ ...entry, message: { ...entry.message, content: [] } }];
      return [];
    },
  );
}

/** In-memory cache only. Restarting reconstructs totals from native session files. */
export class ResearchUsageReader {
  private cache = new Map<
    string,
    {
      stamp: string;
      records: Awaited<ReturnType<typeof readSessionEvidence>>;
      result?: ReturnType<typeof sessionUsage>;
    }
  >();

  async read(
    paths: readonly string[],
    live: readonly UsageSession[] = [],
    asOf?: number,
  ) {
    const total = emptyUsage();
    const managers = new Map(
      live.flatMap((manager) => {
        const path = manager.getSessionFile();
        return path ? [[resolve(path), manager] as const] : [];
      }),
    );
    const pending = [...paths, ...managers.keys()];
    const seen = new Set<string>();
    for (const item of pending) {
      const path = resolve(item);
      if (seen.has(path)) continue;
      seen.add(path);
      try {
        const manager = managers.get(path);
        let records: Awaited<ReturnType<typeof readSessionEvidence>>;
        if (manager)
          records = {
            sessionId: manager.getSessionId(),
            entries: manager.getEntries(),
            incomplete: false,
          };
        else {
          const info = await stat(path);
          const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
          const cached = this.cache.get(path);
          if (cached?.stamp === stamp) records = cached.records;
          else {
            records = await readSessionEvidence(path);
            records.entries = accountingEntries(
              records.sessionId,
              records.entries,
            );
            this.cache.set(path, { stamp, records });
          }
        }
        let entries = records.entries;
        let incomplete = records.incomplete;
        if (asOf !== undefined) {
          const own = ownSessionEntries(records.sessionId, entries);
          // The file index also includes sessions created after the selected event.
          if (own.length && Date.parse(own[0]!.timestamp) > asOf) continue;
          entries = entries.filter((entry) => {
            const time = Date.parse(entry.timestamp);
            if (!Number.isFinite(time)) incomplete = true;
            return time <= asOf;
          });
        }
        const cached =
          !manager && asOf === undefined ? this.cache.get(path) : undefined;
        const result =
          cached?.result ?? sessionUsage(records.sessionId, entries);
        result.usage.incomplete ||= incomplete;
        if (cached) cached.result = result;
        addUsage(total, {
          input: result.usage.input,
          output: result.usage.output,
          cacheRead: result.usage.cache_read,
          cacheWrite: result.usage.cache_write,
        });
        total.incomplete ||= result.usage.incomplete;
        pending.push(...result.helpers);
      } catch {
        // Missing/removed session files must not make a known subtotal look complete.
        total.incomplete = true;
      }
    }
    return total;
  }
}

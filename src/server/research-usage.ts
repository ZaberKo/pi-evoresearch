import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { readSessionEvidence } from "../pi/session-evidence.js";
import {
  addUsage,
  emptyUsage,
  sessionUsageRecords,
  usageFromRecords,
  type UsageRecord,
  type UsageSession,
} from "../pi/usage.js";

interface UsageEvidence {
  entries: UsageRecord[];
  incomplete: boolean;
}

/** In-memory cache only. Restarting reconstructs totals from native session files. */
export class ResearchUsageReader {
  private cache = new Map<
    string,
    {
      stamp: string;
      records: UsageEvidence;
      result?: ReturnType<typeof usageFromRecords>;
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
        let records: UsageEvidence;
        if (manager)
          records = {
            entries: sessionUsageRecords(
              manager.getSessionId(),
              manager.getEntries(),
            ),
            incomplete: false,
          };
        else {
          const info = await stat(path);
          const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
          const cached = this.cache.get(path);
          if (cached?.stamp === stamp) records = cached.records;
          else {
            const evidence = await readSessionEvidence(path);
            records = {
              entries: sessionUsageRecords(
                evidence.sessionId,
                evidence.entries,
              ),
              incomplete: evidence.incomplete,
            };
            this.cache.set(path, { stamp, records });
          }
        }
        let entries = records.entries;
        let incomplete = records.incomplete;
        if (asOf !== undefined) {
          // Extracted records begin at this session's own scope marker.
          // The file index also includes sessions created after the selected event.
          if (entries.length && Date.parse(entries[0]!.timestamp) > asOf)
            continue;
          entries = entries.filter((entry) => {
            const time = Date.parse(entry.timestamp);
            if (!Number.isFinite(time)) incomplete = true;
            return time <= asOf;
          });
        }
        const cached =
          !manager && asOf === undefined ? this.cache.get(path) : undefined;
        const result = cached?.result ?? usageFromRecords(entries);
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

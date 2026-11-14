import { resolve } from "node:path";
import { readSessionRecords } from "../pi/session-reader.js";
import {
  readRecordedSessionAsync,
  sessionFileVersion,
} from "../pi/session-records.js";
import type { SessionRef } from "../protocol/index.js";
import {
  addUsage,
  emptyUsage,
  sessionUsageRecords,
  usageFromRecords,
  type UsageRecord,
  type UsageSession,
} from "../pi/usage.js";

interface SessionUsageRecords {
  entries: UsageRecord[];
  incomplete: boolean;
}

/** In-memory cache only. Restarting reconstructs totals from native session files. */
export class ResearchUsageReader {
  private cache = new Map<
    string,
    {
      stamp: string;
      records: SessionUsageRecords;
      result?: ReturnType<typeof usageFromRecords>;
    }
  >();
  private recorded = new Map<
    string,
    { stamp: string; reference: string; records: SessionUsageRecords }
  >();

  async read(paths: readonly string[], live: readonly UsageSession[] = []) {
    return this.collect(paths, live);
  }

  /** Main roles use published native prefixes, even when clocks collide or move
   * backward. Helpers have no published refs and retain best-effort time bounds.
   */
  async readHistory(references: readonly SessionRef[], asOf: number) {
    return this.collect(
      references.map((ref) => ref.file_path),
      [],
      {
        references: new Map(
          references.map((ref) => [resolve(ref.file_path), ref]),
        ),
        asOf,
      },
    );
  }

  private async collect(
    paths: readonly string[],
    live: readonly UsageSession[],
    history?: {
      references: Map<string, SessionRef>;
      asOf: number;
    },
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
        const ref = history?.references.get(path);
        let records: SessionUsageRecords;
        if (ref) {
          const { stamp } = await sessionFileVersion(path);
          const reference = JSON.stringify(ref);
          const cached = this.recorded.get(path);
          if (cached?.stamp === stamp && cached.reference === reference)
            records = cached.records;
          else {
            const { manager } = await readRecordedSessionAsync(ref, ".");
            records = {
              entries: sessionUsageRecords(
                manager.getSessionId(),
                manager.getEntries(),
              ),
              incomplete: false,
            };
            this.recorded.set(path, { stamp, reference, records });
          }
        } else if (manager)
          records = {
            entries: sessionUsageRecords(
              manager.getSessionId(),
              manager.getEntries(),
            ),
            incomplete: false,
          };
        else {
          const { stamp } = await sessionFileVersion(path);
          const cached = this.cache.get(path);
          if (cached?.stamp === stamp) records = cached.records;
          else {
            const session = await readSessionRecords(path);
            records = {
              entries: sessionUsageRecords(session.sessionId, session.entries),
              incomplete: session.incomplete,
            };
            this.cache.set(path, { stamp, records });
          }
        }
        let entries = records.entries;
        let incomplete = records.incomplete;
        if (history && !ref) {
          // Helpers may finish after the selected event. Their records begin at
          // their own scope marker, counting only the owning session's work.
          if (
            entries.length &&
            Date.parse(entries[0]!.timestamp) > history.asOf
          )
            continue;
          entries = entries.filter((entry) => {
            const time = Date.parse(entry.timestamp);
            if (!Number.isFinite(time)) incomplete = true;
            return time <= history.asOf;
          });
        }
        const cached = !manager && !history ? this.cache.get(path) : undefined;
        const result = cached?.result ?? usageFromRecords(entries);
        if (cached) cached.result = result;
        addUsage(total, {
          input: result.usage.input,
          output: result.usage.output,
          cacheRead: result.usage.cache_read,
          cacheWrite: result.usage.cache_write,
        });
        total.incomplete ||= result.usage.incomplete || incomplete;
        pending.push(...result.helpers);
      } catch {
        // Missing/removed session files must not make a known subtotal look complete.
        total.incomplete = true;
      }
    }
    return total;
  }
}

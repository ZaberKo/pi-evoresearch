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

// Batch metadata checks, but keep large JSONL reads sequential to bound memory.
const statBatchSize = 32;

interface SessionUsageRecords {
  entries: UsageRecord[];
  incomplete: boolean;
  result?: ReturnType<typeof usageFromRecords>;
}

function managerRecords(manager: UsageSession): SessionUsageRecords {
  return {
    entries: sessionUsageRecords(manager.getSessionId(), manager.getEntries()),
    incomplete: false,
  };
}

// Helpers lack published prefixes. A helper first seen after the selected
// event contributes nothing, even when its file has since become incomplete.
function helperUsageAt(entries: UsageRecord[], asOf: number) {
  if (entries.length && Date.parse(entries[0]!.timestamp) > asOf) return;
  let incomplete = false;
  const prefix = entries.filter((entry) => {
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time)) incomplete = true;
    return time <= asOf;
  });
  const result = usageFromRecords(prefix);
  result.usage.incomplete ||= incomplete;
  return result;
}

/** In-memory cache only. Restarting reconstructs totals from native session files. */
export class ResearchUsageReader {
  private cache = new Map<
    string,
    { stamp: string; records: SessionUsageRecords }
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

  private async fileRecords(
    path: string,
    stamp: string,
    ref?: SessionRef,
  ): Promise<SessionUsageRecords> {
    if (ref) {
      const reference = JSON.stringify(ref);
      const cached = this.recorded.get(path);
      if (cached?.stamp === stamp && cached.reference === reference)
        return cached.records;
      const { manager } = await readRecordedSessionAsync(ref, ".");
      const records = managerRecords(manager);
      this.recorded.set(path, { stamp, reference, records });
      return records;
    }
    const cached = this.cache.get(path);
    if (cached?.stamp === stamp) return cached.records;
    const session = await readSessionRecords(path);
    const records = {
      entries: sessionUsageRecords(session.sessionId, session.entries),
      incomplete: session.incomplete,
    };
    this.cache.set(path, { stamp, records });
    return records;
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
    const pending: string[] = [];
    const seen = new Set<string>();
    function enqueue(item: string) {
      const path = resolve(item);
      if (seen.has(path)) return;
      seen.add(path);
      pending.push(path);
    }
    paths.forEach(enqueue);
    managers.forEach((_, path) => enqueue(path));
    let next = 0;
    while (next < pending.length) {
      const batch = pending.slice(next, next + statBatchSize);
      next += batch.length;
      const sources = await Promise.allSettled(
        batch.map(async (path) => {
          const manager = managers.get(path);
          if (manager) return { manager };
          const { stamp } = await sessionFileVersion(path);
          return { path, stamp };
        }),
      );
      for (const source of sources) {
        if (source.status === "rejected") {
          total.incomplete = true;
          continue;
        }
        try {
          const { manager, path, stamp } = source.value;
          const ref = manager ? undefined : history?.references.get(path);
          const records = manager
            ? managerRecords(manager)
            : await this.fileRecords(path, stamp, ref);
          const result =
            history && !ref
              ? helperUsageAt(records.entries, history.asOf)
              : (records.result ??= usageFromRecords(records.entries));
          if (!result) continue;
          addUsage(total, {
            input: result.usage.input,
            output: result.usage.output,
            cacheRead: result.usage.cache_read,
            cacheWrite: result.usage.cache_write,
          });
          total.incomplete ||= result.usage.incomplete || records.incomplete;
          result.helpers.forEach(enqueue);
        } catch {
          // Missing/removed session files must not make a known subtotal look complete.
          total.incomplete = true;
        }
      }
    }
    return total;
  }
}

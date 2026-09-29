import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import {
  addUsage,
  emptyUsage,
  sessionUsage,
  type UsageSession,
} from "../pi/usage.js";

/** In-memory cache only. Restarting reconstructs totals from native session files. */
export class ResearchUsageReader {
  private cache = new Map<
    string,
    { stamp: string; result: ReturnType<typeof sessionUsage> }
  >();

  async read(paths: readonly string[], live: readonly UsageSession[] = []) {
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
        let result: ReturnType<typeof sessionUsage>;
        if (manager)
          result = sessionUsage(manager.getSessionId(), manager.getEntries());
        else {
          const info = await stat(path);
          const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
          const cached = this.cache.get(path);
          if (cached?.stamp === stamp) result = cached.result;
          else {
            const text = await readFile(path, "utf8");
            // A live child may currently be appending a line. Count only complete entries.
            const complete = text.slice(0, text.lastIndexOf("\n") + 1);
            const entries = parseSessionEntries(complete);
            const header = entries[0];
            if (header?.type !== "session")
              throw new Error("Missing native session header");
            result = sessionUsage(
              header.id,
              entries.filter((entry) => entry.type !== "session"),
            );
            // Pi skips malformed JSONL lines. Keep the known subtotal, but do
            // not claim complete accounting when records were skipped or torn.
            result.usage.incomplete ||=
              text.slice(complete.length).trim().length > 0 ||
              entries.length !==
                complete.split("\n").filter((line) => line.trim()).length;
            this.cache.set(path, { stamp, result });
          }
        }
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

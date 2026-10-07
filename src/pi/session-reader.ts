import { readFile } from "node:fs/promises";
import {
  parseSessionEntries,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { helperSessionType, usageScopeType } from "./usage.js";

/** Read complete native records without creating a SessionManager or modifying the writer's file. */
export async function readSessionRecords(path: string) {
  const text = await readFile(path, "utf8");
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  const records = parseSessionEntries(complete);
  const header = records[0];
  if (header?.type !== "session")
    throw new Error("Missing native session header");
  return {
    sessionId: header.id,
    entries: records.filter(
      (entry): entry is SessionEntry => entry.type !== "session",
    ),
    incomplete:
      text.slice(complete.length).trim().length > 0 ||
      records.length !==
        complete.split("\n").filter((line) => line.trim()).length,
  };
}

/** A copied branch is not new activity in the receiving session. */
export function ownSessionEntries(
  sessionId: string,
  entries: readonly SessionEntry[],
) {
  const start = entries.findIndex(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === usageScopeType &&
      (entry.data as { session_id?: string } | undefined)?.session_id ===
        sessionId,
  );
  return start < 0 ? [] : entries.slice(start);
}

/** Best-effort last durable activity, before shutdown repair introduces detection-time records. */
export async function lastSessionActivity(
  paths: readonly string[],
  from: number,
  until: number,
) {
  let latest = from;
  const seen = new Set<string>();
  const pending = [...paths];
  for (const path of pending) {
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      const records = await readSessionRecords(path);
      for (const entry of ownSessionEntries(
        records.sessionId,
        records.entries,
      )) {
        const timestamp = Date.parse(entry.timestamp);
        if (!Number.isFinite(timestamp) || timestamp > until) continue;
        latest = Math.max(latest, timestamp);
        if (entry.type === "custom" && entry.customType === helperSessionType) {
          const file = (entry.data as { file_path?: unknown } | undefined)
            ?.file_path;
          if (typeof file === "string") pending.push(file);
        }
      }
    } catch {
      // Missing or damaged session files must not prevent database recovery.
    }
  }
  return latest;
}

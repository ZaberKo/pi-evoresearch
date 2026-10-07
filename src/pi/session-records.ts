import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type FileEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "../protocol/index.js";
import { sessionBranch } from "./context-entries.js";

/** Display caches share invalidation for appends, replacements and in-place edits. */
export async function sessionFileVersion(path: string) {
  const info = await stat(path, { bigint: true });
  return {
    stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    size: Number(info.size),
  };
}

export function branchHash(entries: SessionEntry[]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/** Capture both native identities in the writer, before asynchronous publication. */
export function reference(
  manager: SessionManager,
  leafId = manager.getLeafId(),
): SessionRef {
  const path = manager.getSessionFile();
  if (!path)
    throw new Error("Research sessions must persist in native Pi JSONL.");
  return {
    file_path: path,
    session_id: manager.getSessionId(),
    leaf_id: leafId,
    last_entry_id: manager.getEntries().at(-1)?.id ?? null,
    branch_hash: branchHash(leafId ? manager.getBranch(leafId) : []),
  };
}

/** Read a named native history prefix, without opening or repairing the writer's
 * file. Later records, including unfinished writes, are irrelevant to that prefix.
 * `available` is only for finding the completion of a pending launch tool batch;
 * `complete` is required before taking ownership of a file for resume/fork.
 */
export function readRecordedSession(
  ref: SessionRef,
  cwd: string,
  options: { scope?: "recorded" | "available" | "complete" } = {},
) {
  return parseRecordedSession(readFileSync(ref.file_path), ref, cwd, options);
}

/** Display readers yield during file I/O; recovery retains its synchronous API. */
export async function readRecordedSessionAsync(
  ref: SessionRef,
  cwd: string,
  options: { scope?: "recorded" | "available" | "complete" } = {},
) {
  return parseRecordedSession(await readFile(ref.file_path), ref, cwd, options);
}

function parseRecordedSession(
  data: Buffer,
  ref: SessionRef,
  cwd: string,
  options: { scope?: "recorded" | "available" | "complete" },
) {
  if (
    (ref.last_entry_id !== null &&
      (typeof ref.last_entry_id !== "string" || !ref.last_entry_id)) ||
    (ref.leaf_id !== null &&
      (typeof ref.leaf_id !== "string" || !ref.leaf_id)) ||
    typeof ref.branch_hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(ref.branch_hash)
  )
    throw new Error(
      "Invalid recorded session reference: entry IDs and a valid branch hash are required.",
    );
  if (!data.length) throw new Error("The recorded session file is empty.");
  const scope = options.scope ?? "recorded";
  const entries: FileEntry[] = [];
  let found = false;
  let offset = 0;
  while (offset < data.length) {
    const newline = data.indexOf(10, offset);
    if (newline < 0) {
      if (scope === "complete")
        throw new Error(
          "The recorded session ends with an incomplete JSONL record.",
        );
      break;
    }
    const line = data.subarray(offset, newline).toString("utf8");
    offset = newline + 1;
    if (!line.trim()) continue;
    let entry: FileEntry;
    try {
      entry = JSON.parse(line);
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.id !== "string" ||
        !entry.id
      )
        throw new Error("Missing native entry identity");
    } catch {
      throw new Error("The recorded session contains a damaged JSONL record.");
    }
    if (!entries.length) {
      if (entry.type !== "session" || entry.id !== ref.session_id)
        throw new Error(
          "Session identity does not match the recorded reference.",
        );
      if (entry.version !== CURRENT_SESSION_VERSION)
        throw new Error(
          "Unsupported native session format; research recovery does not rewrite source sessions.",
        );
      found = ref.last_entry_id === null;
    } else {
      if (entry.type === "session")
        throw new Error("Duplicate native session header.");
      if (entry.id === ref.last_entry_id) found = true;
    }
    entries.push(entry);
    if (found && scope === "recorded") break;
  }
  if (!found)
    throw new Error(
      "The recorded session history boundary is missing or incomplete.",
    );
  const header = entries[0];
  if (!header || header.type !== "session")
    throw new Error("Missing native session header.");
  const nativeEntries = entries.slice(1) as SessionEntry[];
  const end =
    ref.last_entry_id === null
      ? -1
      : nativeEntries.findIndex((e) => e.id === ref.last_entry_id);
  const recorded = nativeEntries.slice(0, end + 1);
  if (ref.leaf_id && !recorded.some((entry) => entry.id === ref.leaf_id))
    throw new Error("The fixed source session leaf is missing.");
  const branch = sessionBranch(recorded, ref.leaf_id);
  if (branchHash(branch) !== ref.branch_hash)
    throw new Error("The recorded source branch content has changed.");
  if (scope !== "recorded") sessionBranch(nativeEntries, ref.leaf_id);
  const manager = SessionManager.inMemory(cwd, undefined, entries);
  return { manager, header };
}

/** Only resume or fork a complete source file; validation itself never writes it. */
export function openRecordedSession(
  ref: SessionRef,
  cwd: string,
  sessionDir: string,
  requireCurrentBranch = true,
): SessionManager {
  const { manager } = readRecordedSession(ref, cwd, { scope: "complete" });
  if (
    requireCurrentBranch &&
    ref.leaf_id &&
    !sessionBranch(manager.getEntries()).some(
      (entry) => entry.id === ref.leaf_id,
    )
  )
    throw new Error(
      "The current session branch no longer descends from the recorded leaf.",
    );
  return SessionManager.open(ref.file_path, sessionDir, cwd);
}

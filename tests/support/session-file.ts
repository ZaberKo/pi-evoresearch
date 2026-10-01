import { writeFileSync } from "node:fs";
import { dirname, basename } from "node:path";
import {
  CURRENT_SESSION_VERSION,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { branchHash } from "../../src/pi/session-records.js";
import { sessionBranch } from "../../src/pi/context-entries.js";
import type { SessionRef } from "../../src/protocol/index.js";

/** Synthetic native records with real identity/hash semantics for HTTP/UI fixtures. */
export function writeSessionFile(
  path: string,
  records: unknown[],
  leafId?: string | null,
): SessionRef {
  const entries = records as SessionEntry[];
  const leaf = leafId === undefined ? (entries.at(-1)?.id ?? null) : leafId;
  const sessionId = basename(path);
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: sessionId,
    cwd: dirname(path),
    timestamp: new Date().toISOString(),
  };
  writeFileSync(
    path,
    [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") +
      "\n",
  );
  return {
    file_path: path,
    session_id: sessionId,
    leaf_id: leaf,
    last_entry_id: entries.at(-1)?.id ?? null,
    branch_hash: branchHash(sessionBranch(entries, leaf)),
  };
}

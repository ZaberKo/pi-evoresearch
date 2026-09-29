import {
  buildSessionProjection,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";

/** Validate the selected JSONL path before Pi's projection. Native traversal
 * falls back to the latest entry for an unknown leaf and does not detect cycles.
 * Neither behavior is appropriate for a recorded research reference.
 */
export function sessionBranch(
  entries: readonly SessionEntry[],
  leafId?: string | null,
): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (byId.has(entry.id))
      throw new Error("Duplicate native session entry ID.");
    byId.set(entry.id, entry);
  }
  let id = leafId === undefined ? entries.at(-1)?.id : leafId;
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  while (id) {
    if (seen.has(id))
      throw new Error("Native session branch contains a cycle.");
    const entry = byId.get(id);
    if (!entry)
      throw new Error("Recorded session leaf or ancestor is missing.");
    seen.add(id);
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}

/** Model-visible entries with original identities, for cuts and context views.
 * Pi owns compaction and context-edit semantics; raw history remains untouched.
 */
export function modelContextEntries(
  entries: SessionEntry[],
  leafId?: string | null,
): SessionEntry[] {
  return projectionContextEntries(
    buildSessionProjection(sessionBranch(entries, leafId)),
  );
}

export function projectionContextEntries(
  projection: SessionProjection,
): SessionEntry[] {
  return projection.entries.flatMap(
    ({ sourceEntry, messages }): SessionEntry[] => {
      const message = messages[0];
      if (!message) return [];
      if (sourceEntry.type === "message") return [{ ...sourceEntry, message }];
      if (sourceEntry.type === "custom_message" && message.role === "custom")
        return [{ ...sourceEntry, content: message.content }];
      return [sourceEntry];
    },
  );
}

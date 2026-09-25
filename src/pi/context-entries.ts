import {
  buildSessionProjection,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";

/** Model-visible entries with original identities, for cuts and context views.
 * Pi owns compaction and context-edit semantics; raw history remains untouched.
 */
export function modelContextEntries(
  entries: SessionEntry[],
  leafId?: string | null,
): SessionEntry[] {
  return projectionContextEntries(buildSessionProjection(entries, leafId));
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

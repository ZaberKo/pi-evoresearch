import type { SessionRef } from "../protocol/index.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { branchHash, readRecordedSession } from "./session-records.js";
import { modelContextEntries } from "./context-entries.js";

/** Freeze at the first complete tool batch containing the launch message, never at later dialogue. */
export function completeLaunchSnapshot(
  ref: SessionRef,
  cwd: string,
  sourceEnded = false,
): SessionRef | null {
  if (!ref.leaf_id)
    throw new Error("The launch snapshot has no conversation entry");
  const { manager } = readRecordedSession(ref, cwd, { scope: "available" });
  const initial = modelContextEntries(manager.getEntries(), ref.leaf_id);
  const pending = new Set<string>();
  const consume = (entry: SessionEntry) => {
    if (entry.type !== "message") return;
    if (entry.message.role === "assistant")
      for (const part of entry.message.content) {
        if (part.type === "toolCall") pending.add(part.id);
      }
    if (entry.message.role === "toolResult")
      pending.delete(entry.message.toolCallId);
  };
  // Earlier interrupted calls are Pi's responsibility. Only this launch batch
  // determines when its Reviewer reference is frozen.
  const launchIndex = initial.findLastIndex(
    (entry) => entry.type === "message" && entry.message.role === "assistant",
  );
  initial.slice(Math.max(0, launchIndex)).forEach(consume);
  if (!pending.size) {
    return ref;
  }
  let leaf = ref.leaf_id;
  const captured = (): SessionRef => ({
    ...ref,
    leaf_id: leaf,
    last_entry_id: leaf,
    branch_hash: branchHash(manager.getBranch(leaf)),
  });
  for (const entry of manager.getEntries()) {
    if (entry.parentId !== leaf) continue;
    // A later input/answer starts a different turn. Never wait through that
    // turn or include it in the assignment's historical reference.
    if (
      entry.type === "custom_message" ||
      entry.type === "compaction" ||
      (entry.type === "message" &&
        ["user", "assistant"].includes(entry.message.role))
    )
      return captured();
    leaf = entry.id;
    if (entry.type === "context_edit") {
      pending.clear();
      const context = modelContextEntries(manager.getEntries(), leaf);
      const last = context.findLastIndex(
        (item) => item.type === "message" && item.message.role === "assistant",
      );
      context.slice(Math.max(0, last)).forEach(consume);
    } else consume(entry);
    if (!pending.size) return captured();
  }
  return sourceEnded ? captured() : null;
}
/** Inspect a real saved return, without synthesizing a result or changing history. */
export function recordedLaunchResult(
  ref: SessionRef,
  cwd: string,
  requestId: string,
): "pending" | "succeeded" | "failed" {
  const prefix = "launch:" + ref.session_id + ":";
  if (!requestId.startsWith(prefix))
    throw new Error("Launch request does not identify its native tool call");
  const callId = requestId.slice(prefix.length);
  const { manager } = readRecordedSession(ref, cwd, { scope: "available" });
  const branch = manager.getBranch(ref.leaf_id!);
  const callIndex = branch.findLastIndex(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.content.some(
        (part) =>
          part.type === "toolCall" &&
          part.id === callId &&
          part.name === "launch_worker",
      ),
  );
  if (callIndex < 0)
    throw new Error("Launch context is missing its launch_worker call");
  const outcome = (entry: SessionEntry) =>
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolCallId === callId
      ? entry.message.isError
        ? ("failed" as const)
        : ("succeeded" as const)
      : undefined;
  for (const entry of branch.slice(callIndex + 1)) {
    const saved = outcome(entry);
    if (saved) return saved;
  }
  let leaf = ref.leaf_id;
  const entries = manager.getEntries();
  const start = entries.findIndex((entry) => entry.id === leaf) + 1;
  for (const entry of entries.slice(start)) {
    if (entry.parentId !== leaf) continue;
    if (
      entry.type === "message" &&
      ["user", "assistant"].includes(entry.message.role)
    )
      break;
    leaf = entry.id;
    const saved = outcome(entry);
    if (saved) return saved;
  }
  return "pending";
}

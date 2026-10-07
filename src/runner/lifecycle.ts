import { open } from "node:fs/promises";
import type {
  AgentSession,
  AgentSessionEvent,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Role, SessionRef } from "../protocol/index.js";
import { reference, readRecordedSession } from "../pi/context.js";
/** Intermediate agent_end may still be followed by native overflow compact/retry. */
export function settledRoleError(
  event: AgentSessionEvent,
  session: Pick<AgentSession, "messages">,
): Error | undefined {
  if (event.type !== "agent_settled") return;
  const last = [...session.messages]
    .reverse()
    .find((message) => message.role === "assistant");
  if (last?.role === "assistant" && last.stopReason === "error")
    return new Error(
      last.errorMessage ?? "Role model request failed after retries.",
    );
}
export function lastAssistant(session: AgentSession): string {
  const message = [...session.messages]
    .reverse()
    .find((m) => m.role === "assistant");
  if (!message || message.role !== "assistant")
    throw new Error("The role did not produce an assistant response.");
  if (message.stopReason === "error" || message.stopReason === "aborted")
    throw new Error(message.errorMessage ?? "Role model request failed.");
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}
/** Verify the captured native entry exists on disk before acknowledging inbox delivery. */
export async function durableSessionReference(
  manager: SessionManager,
): Promise<SessionRef | null> {
  const ref = reference(manager);
  let file;
  try {
    // Windows FlushFileBuffers requires write access, even without writes.
    file = await open(ref.file_path, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    await file.sync();
    readRecordedSession(ref, manager.getCwd());
    return ref;
  } finally {
    await file.close();
  }
}
export function roleMailbox(role: Role, workerId?: string): string | null {
  return role === "reviewer"
    ? null
    : role === "researcher"
      ? "researcher"
      : (workerId ?? null);
}

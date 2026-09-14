import { open } from "node:fs/promises";
import type {
  AgentSession,
  AgentSessionEvent,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Role, SessionRef } from "../protocol/index.js";
import { reference } from "../pi/context.js";
/** The checkpoint preceding a pending assistant tool batch, including its original user request. */
export function closedReference(manager: SessionManager): SessionRef {
  const branch = manager.getBranch();
  const pending = new Set<string>();
  let lastClosed: string | null = null;
  for (const entry of branch) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "assistant")
        for (const part of message.content)
          if (part.type === "toolCall") pending.add(part.id);
      if (message.role === "toolResult") pending.delete(message.toolCallId);
    }
    if (!pending.size) lastClosed = entry.id;
  }
  if (!lastClosed)
    throw new Error(
      "There is no closed native conversation boundary for dispatch.",
    );
  return reference(manager, lastClosed);
}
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
/** Pi defers its first JSONL write until an assistant message. Never acknowledge memory-only inbox entries. */
export async function durableSessionReference(
  manager: SessionManager,
): Promise<SessionRef | null> {
  const ref = reference(manager);
  let file;
  try {
    file = await open(ref.path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    await file.sync();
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

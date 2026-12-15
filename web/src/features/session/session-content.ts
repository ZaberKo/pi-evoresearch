import type { NestedToolCalls } from "@earendil-works/pi-ai";
import {
  BACKGROUND_JOBS_NOTIFICATION,
  BACKGROUND_JOBS_TITLE,
} from "@evo/background/notification.js";

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "image"; source?: string; mimeType: string }
  | { type: "unknown"; value: unknown };

export type ConversationItem =
  | {
      kind: "message";
      id: string;
      role: string;
      label: string;
      blocks: ContentBlock[];
    }
  | ToolItem;

export interface ToolItem {
  kind: "tool";
  id: string;
  callId?: string;
  name: string;
  hasCall: boolean;
  input?: unknown;
  result?: {
    blocks: ContentBlock[];
    isError: boolean;
    details?: unknown;
    nestedCalls?: NestedToolCalls;
  };
}

export function contentBlocks(content: unknown): ContentBlock[] {
  if (content == null) return [];
  const parts = Array.isArray(content) ? content : [content];
  return parts.flatMap((part): ContentBlock[] => {
    if (typeof part === "string")
      return part ? [{ type: "text", text: part }] : [];
    const block = record(part);
    if (block?.type === "text" && typeof block.text === "string")
      return [{ type: "text", text: block.text }];
    if (block?.type === "thinking" && typeof block.thinking === "string")
      return [{ type: "thinking", text: block.thinking }];
    if (block?.type === "image") {
      const mimeType =
        typeof block.mimeType === "string" ? block.mimeType : "unknown";
      // Only recorded raster attachments are previewed, never executable SVG/HTML.
      const source =
        ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
          mimeType,
        ) &&
        typeof block.data === "string" &&
        /^[A-Za-z0-9+/=\r\n]+$/.test(block.data)
          ? `data:${mimeType};base64,${block.data}`
          : undefined;
      return [{ type: "image", mimeType, source }];
    }
    return [{ type: "unknown", value: part }];
  });
}

/** Presentation only: native messages remain unchanged. Pair by ID, never tool name.
 * Results outside the loaded call range remain visible, including across pagination.
 */
export function conversationItems(entries: unknown[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  const calls = new Map<string, ToolItem>();
  for (const [index, value] of entries.entries()) {
    const entry = record(value);
    if (!entry) continue;
    const message = record(entry.message) ?? entry;
    const id = typeof entry.id === "string" ? entry.id : `entry-${index}`;
    const customType = message.customType ?? entry.customType;
    if (entry.type === "custom" && customType === "evoresearch.session_display")
      continue;
    const summaryType =
      entry.type === "compaction" || message.role === "compactionSummary"
        ? "Compaction summary"
        : entry.type === "branch_summary" || message.role === "branchSummary"
          ? "Branch summary"
          : undefined;
    const role =
      customType === "evoresearch-inbox" ||
      customType === BACKGROUND_JOBS_NOTIFICATION
        ? "notification"
        : summaryType
          ? "summary"
          : typeof message.role === "string"
            ? message.role
            : "context";
    const label =
      customType === BACKGROUND_JOBS_NOTIFICATION
        ? BACKGROUND_JOBS_TITLE
        : (summaryType ??
          (role === "context" || role === "custom"
            ? String(customType ?? "Context")
            : role));
    if (role === "bashExecution") {
      items.push({
        kind: "tool",
        id,
        name: "User shell command",
        hasCall: true,
        input: { command: message.command },
        result: {
          blocks: contentBlocks(message.output),
          isError:
            message.cancelled === true ||
            (typeof message.exitCode === "number" && message.exitCode !== 0),
          details: {
            exitCode: message.exitCode,
            cancelled: message.cancelled,
            truncated: message.truncated,
            fullOutputPath: message.fullOutputPath,
            excludeFromContext: message.excludeFromContext,
          },
        },
      });
      continue;
    }
    if (role === "toolResult") {
      const callId =
        typeof message.toolCallId === "string" ? message.toolCallId : undefined;
      const result = {
        blocks: contentBlocks(message.content),
        isError: message.isError === true,
        details: message.details,
        nestedCalls: message.nestedCalls as NestedToolCalls | undefined,
      };
      const call = callId ? calls.get(callId) : undefined;
      if (call) {
        call.result = result;
        calls.delete(callId!);
      } else {
        items.push({
          kind: "tool",
          id,
          callId,
          name: String(message.toolName ?? "Tool result"),
          hasCall: false,
          result,
        });
      }
      continue;
    }
    const content = message.content ?? message.summary ?? entry.summary;
    const parts = Array.isArray(content)
      ? content
      : content == null
        ? []
        : [content];
    let blocks: ContentBlock[] = [];
    let section = 0;
    const flush = () => {
      if (blocks.length)
        items.push({
          kind: "message",
          id: `${id}:${section++}`,
          role,
          label,
          blocks,
        });
      blocks = [];
    };
    for (const part of parts) {
      const block = record(part);
      if (role === "assistant" && block?.type === "toolCall") {
        flush();
        const callId = typeof block.id === "string" ? block.id : undefined;
        const tool: ToolItem = {
          kind: "tool",
          id: `${id}:${section++}`,
          callId,
          name: String(block.name ?? "Tool"),
          hasCall: true,
          input: block.arguments,
        };
        items.push(tool);
        if (callId) calls.set(callId, tool);
      } else blocks.push(...contentBlocks(part));
    }
    flush();
    if (
      message.errorMessage ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    )
      items.push({
        kind: "message",
        id: `${id}:error`,
        role: "error",
        label:
          message.stopReason === "aborted"
            ? "Assistant interrupted"
            : "Assistant error",
        blocks: [
          {
            type: "text",
            text: String(
              message.errorMessage ?? "The assistant response was interrupted.",
            ),
          },
        ],
      });
  }
  return items;
}

/** A bounded summary, with full, typed values retained in the expanded input. */
export function toolInputPreview(input: unknown): string {
  const args = record(input);
  if (!args)
    return input === undefined ? "" : JSON.stringify(input).slice(0, 160);
  return (
    Object.entries(args)
      .slice(0, 3)
      .map(([key, value]) => {
        const text =
          typeof value === "string"
            ? JSON.stringify(value.replace(/\s+/g, " "))
            : JSON.stringify(value);
        return `${key}: ${text?.slice(0, 70)}${text?.length > 70 ? "…" : ""}`;
      })
      .join(" · ") + (Object.keys(args).length > 3 ? " · …" : "")
  );
}

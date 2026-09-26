import {
  buildSessionProjection,
  calculateContextTokens,
  estimateTokens,
  type AgentSession,
  type AgentSessionEvent,
  type SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SessionDisplay } from "../protocol/index.js";

const modelEntryType = "evoresearch.session_display";
const timingEntryType = "evoresearch.response_timing";
interface ModelDisplay {
  model: string;
  model_name: string;
  contextWindow: number;
}
interface ResponseTiming {
  message_id: string;
  duration_ms: number;
}
const finished = new WeakMap<
  AgentSession,
  { message: object; duration_ms: number }[]
>();
const responses = new WeakMap<
  AgentSession,
  { started: number; tokens: number }
>();

/** Runtime timing is volatile; only a completed response's duration is archived.
 * Token counts remain in Pi's native assistant usage, never a second copy.
 */
export function observeSessionResponse(
  session: AgentSession,
  manager: SessionManager,
  event: AgentSessionEvent,
  now = performance.now(),
): void {
  if (event.type === "message_start" && event.message.role === "assistant") {
    responses.set(session, { started: now, tokens: 0 });
  } else if (
    event.type === "message_update" &&
    event.message.role === "assistant"
  ) {
    const response = responses.get(session);
    if (response) response.tokens = estimateTokens(event.message);
  } else if (
    event.type === "message_end" &&
    event.message.role === "assistant"
  ) {
    const response = responses.get(session);
    responses.delete(session);
    if (!response || now <= response.started) return;
    const pending = finished.get(session) ?? [];
    pending.push({
      message: event.message,
      duration_ms: now - response.started,
    });
    finished.set(session, pending);
  } else if (event.type === "turn_end") {
    recordResponseTimings(manager, session);
  }
}

function recordResponseTimings(
  manager: SessionManager,
  session: AgentSession,
): void {
  const pending = finished.get(session);
  if (!pending?.length) return;
  const branch = manager.getBranch();
  const remaining = [];
  for (const response of pending) {
    const entry = branch.findLast(
      (item) => item.type === "message" && item.message === response.message,
    );
    if (!entry) {
      remaining.push(response);
      continue;
    }
    manager.appendCustomEntry(timingEntryType, {
      message_id: entry.id,
      duration_ms: response.duration_ms,
    } satisfies ResponseTiming);
  }
  finished.set(session, remaining);
}

/** Persist only model metadata missing from native model_change entries. */
export function recordSessionDisplay(
  manager: SessionManager,
  session: AgentSession,
): void {
  recordResponseTimings(manager, session);
  const model = session.model;
  if (!model) return;
  const data: ModelDisplay = {
    model: `${model.provider}/${model.id}`,
    model_name: model.name || model.id,
    contextWindow: model.contextWindow,
  };
  const previous = manager
    .getBranch()
    .findLast(
      (entry) => entry.type === "custom" && entry.customType === modelEntryType,
    );
  if (
    previous?.type !== "custom" ||
    JSON.stringify(previous.data) !== JSON.stringify(data)
  )
    manager.appendCustomEntry(modelEntryType, data);
}

/** Read only the selected branch and never count messages after the last API usage. */
export function recordedSessionDisplay(
  entries: SessionEntry[],
  leafId?: string | null,
): SessionDisplay | null {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  let entry = byId.get(
    leafId === undefined ? (entries.at(-1)?.id ?? "") : (leafId ?? ""),
  );
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  while (entry && !seen.has(entry.id)) {
    seen.add(entry.id);
    branch.push(entry);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined;
  }
  if (!branch.length) return null;
  branch.reverse();
  const projection = buildSessionProjection(branch, branch.at(-1)!.id);
  const model = projection.model
    ? `${projection.model.provider}/${projection.model.modelId}`
    : null;
  const metadata = branch.findLast(
    (item) => item.type === "custom" && item.customType === modelEntryType,
  );
  const descriptor =
    metadata?.type === "custom" ? (metadata.data as ModelDisplay) : null;
  const matched =
    descriptor && (!model || descriptor.model === model) ? descriptor : null;
  // Compression/edits invalidate old usage. A model switch invalidates the old denominator too.
  const boundary = branch.findLastIndex(
    (item) =>
      item.type === "compaction" ||
      item.type === "context_edit" ||
      item.type === "model_change",
  );
  const last = branch
    .slice(boundary + 1)
    .findLast(
      (item) =>
        item.type === "message" &&
        item.message.role === "assistant" &&
        item.message.stopReason !== "error" &&
        item.message.stopReason !== "aborted" &&
        item.message.usage &&
        calculateContextTokens(item.message.usage) > 0,
    );
  const message =
    last?.type === "message" && last.message.role === "assistant"
      ? last.message
      : null;
  const tokens = message ? calculateContextTokens(message.usage) : null;
  const latestResponse = branch
    .slice(boundary + 1)
    .findLast(
      (item) => item.type === "message" && item.message.role === "assistant",
    );
  const timing = branch.findLast(
    (item) =>
      item.type === "custom" &&
      item.customType === timingEntryType &&
      (item.data as ResponseTiming).message_id === last?.id,
  );
  const duration =
    timing?.type === "custom" ? (timing.data as ResponseTiming).duration_ms : 0;
  const window = matched?.contextWindow;
  return {
    model: model ?? matched?.model ?? null,
    model_name: matched?.model_name ?? null,
    thinking_level: projection.thinkingLevel,
    context_usage:
      window && window > 0
        ? {
            tokens,
            contextWindow: window,
            percent: tokens === null ? null : (tokens / window) * 100,
          }
        : null,
    response_speed:
      message && last?.id === latestResponse?.id && duration > 0
        ? {
            tokens_per_second: message.usage.output / (duration / 1000),
            estimated: false,
            streaming: false,
          }
        : null,
  };
}

export function sessionDisplay(
  session: AgentSession,
  now = performance.now(),
): SessionDisplay {
  const display = recordedSessionDisplay(session.sessionManager.getBranch());
  const model = session.model;
  const window = model?.contextWindow;
  const modelId = model ? `${model.provider}/${model.id}` : null;
  const tokens =
    display?.model === modelId ? (display.context_usage?.tokens ?? null) : null;
  const response = responses.get(session);
  const elapsed = response ? (now - response.started) / 1000 : 0;
  return {
    model: modelId,
    model_name: model?.name || model?.id || null,
    thinking_level: session.thinkingLevel,
    context_usage:
      window && window > 0
        ? {
            tokens,
            contextWindow: window,
            percent: tokens === null ? null : (tokens / window) * 100,
          }
        : null,
    response_speed: response
      ? elapsed > 0 && response.tokens > 0
        ? {
            tokens_per_second: response.tokens / elapsed,
            estimated: true,
            streaming: true,
          }
        : null
      : (display?.response_speed ?? null),
  };
}

import {
  buildSessionProjection,
  calculateContextTokens,
  estimateTokens,
  type AgentSession,
  type AgentSessionEvent,
  type SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SessionContext, SessionDisplay } from "../protocol/index.js";
import { sessionBranch } from "./context-entries.js";

const modelEntryType = "evoresearch.session_display";
interface ModelDisplay {
  model: string;
  model_name: string;
  contextWindow: number;
}
const completed = new WeakMap<
  AgentSession,
  {
    message: object;
    speed: SessionDisplay["response_speed"];
  }
>();
const responses = new WeakMap<
  AgentSession,
  { started: number; tokens: number }
>();

/** Response speed is live telemetry only; never append it to the native history. */
export function observeSessionResponse(
  session: AgentSession,
  event: AgentSessionEvent,
  now = performance.now(),
): void {
  if (event.type === "message_start" && event.message.role === "assistant") {
    completed.delete(session);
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
    completed.delete(session);
    if (
      !response ||
      now <= response.started ||
      event.message.stopReason === "error" ||
      event.message.stopReason === "aborted" ||
      event.message.usage.output <= 0
    )
      return;
    completed.set(session, {
      message: event.message,
      speed: {
        tokens_per_second:
          event.message.usage.output / ((now - response.started) / 1000),
        estimated: false,
        streaming: false,
      },
    });
  }
}

/** Persist only model metadata missing from native model_change entries. */
export function recordSessionDisplay(
  manager: SessionManager,
  session: AgentSession,
): void {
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
export function recordedSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
): SessionContext | null {
  const branch = sessionBranch(entries, leafId);
  if (!branch.length) return null;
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
  };
}

export function sessionDisplay(
  session: AgentSession,
  now = performance.now(),
): SessionDisplay {
  const branch = session.sessionManager.getBranch();
  const display = recordedSessionContext(branch);
  const model = session.model;
  const window = model?.contextWindow;
  const modelId = model ? `${model.provider}/${model.id}` : null;
  const tokens =
    display?.model === modelId ? (display.context_usage?.tokens ?? null) : null;
  const response = responses.get(session);
  const elapsed = response ? (now - response.started) / 1000 : 0;
  const finished = completed.get(session);
  // A branch switch, model change, compaction or newer response invalidates the speed.
  const latest =
    finished && !response
      ? branch.findLast(
          (entry) =>
            entry.type === "compaction" ||
            entry.type === "context_edit" ||
            entry.type === "model_change" ||
            (entry.type === "message" && entry.message.role === "assistant"),
        )
      : undefined;
  const completedSpeed =
    display?.model === modelId &&
    latest?.type === "message" &&
    latest.message === finished?.message
      ? finished!.speed
      : null;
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
      : completedSpeed,
  };
}

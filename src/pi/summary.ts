import type { ModelControl } from "./model-control.js";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  convertToLlm,
  generateSummary,
  type AgentSession,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Summarize } from "./context.js";
import { createSummaryStream } from "./summary-request.js";

export interface SessionSummary {
  summarize: Summarize;
  keepRecentTokens: number;
}

/** Resolve Pi's virtual model against the material that will be summarized. */
export async function resolveSummaryModel(
  session: AgentSession,
  runtime: ModelRuntime,
  signal?: AbortSignal,
  messages: AgentMessage[] = session.messages,
): Promise<{ model: Model<Api>; thinkingLevel: ModelThinkingLevel }> {
  signal?.throwIfAborted();
  const selected = session.model;
  if (!selected) throw new Error("No Pi model is selected for summarization.");
  const resolved =
    selected.api === "pi-virtual"
      ? await runtime.resolveModel(selected, convertToLlm(messages), {
          reason: "direct",
          thinkingLevel: session.thinkingLevel,
          signal,
        })
      : { model: selected, thinkingLevel: session.thinkingLevel };
  signal?.throwIfAborted();
  return resolved;
}

/** Resolve the same model and compaction settings used by native Pi summaries. */
export async function prepareSessionSummary(options: {
  session: AgentSession;
  runtime: ModelRuntime;
  manager: SessionManager;
  summarize?: Summarize;
  /** Summary material may come from a different, read-only session. */
  messages?: AgentMessage[];
  signal?: AbortSignal;
  modelControl?: ModelControl;
  wrapModelStream?: (request: StreamFn) => StreamFn;
}): Promise<SessionSummary> {
  const { session, runtime, manager, signal } = options;
  const { model, thinkingLevel } = await resolveSummaryModel(
    session,
    runtime,
    signal,
    options.messages,
  );
  const settings = session.settingsManager;
  const compaction = settings.getCompactionSettings(model);
  const summarize: Summarize =
    options.summarize ??
    (async (request) => {
      const requestSignal = request.signal ?? signal;
      return generateSummary(
        request.messages,
        model,
        undefined,
        undefined,
        undefined,
        requestSignal,
        request.instructions,
        request.previousSummary,
        thinkingLevel,
        createSummaryStream({
          runtime,
          manager,
          retry: settings.getRetrySettings(),
          signal: requestSignal,
          modelControl: options.modelControl,
          wrapModelStream: options.wrapModelStream,
        }),
        undefined,
        undefined,
        undefined,
        manager.getSessionId(),
      );
    });
  return {
    keepRecentTokens: compaction.keepRecentTokens,
    summarize: async (request) => {
      const requestSignal =
        request.signal && signal
          ? AbortSignal.any([request.signal, signal])
          : (request.signal ?? signal);
      requestSignal?.throwIfAborted();
      const text = await summarize({ ...request, signal: requestSignal });
      requestSignal?.throwIfAborted();
      if (!text.trim())
        throw new Error("Summary generation returned empty text.");
      return text;
    },
  };
}

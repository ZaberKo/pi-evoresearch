import type { ModelControl } from "./model-control.js";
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

/** Resolve native virtual selections before sizing a standalone summary. */
export async function resolveSummaryModel(
  session: AgentSession,
  runtime: ModelRuntime,
  signal?: AbortSignal,
): Promise<{ model: Model<Api>; thinkingLevel: ModelThinkingLevel }> {
  signal?.throwIfAborted();
  const selected = session.model;
  if (!selected) throw new Error("No Pi model is selected for summarization.");
  const resolved =
    selected.api === "pi-virtual"
      ? await runtime.resolveModel(selected, convertToLlm(session.messages), {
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
  signal?: AbortSignal;
  modelControl?: ModelControl;
}): Promise<SessionSummary> {
  const { session, runtime, manager, signal } = options;
  const { model, thinkingLevel } = await resolveSummaryModel(
    session,
    runtime,
    signal,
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

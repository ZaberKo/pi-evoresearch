import type { ModelControl } from "./model-control.js";
import {
  convertToLlm,
  type AgentSession,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  retryAssistantCall,
  type AssistantMessage,
  type RetryPolicy,
} from "@earendil-works/pi-ai";
import type { Summarize } from "./context.js";

export interface SessionSummary {
  summarize: Summarize;
  keepRecentTokens: number;
}

/** Retry one summary request in place after the user restores its API access. */
export async function completeSummaryRequest(options: {
  produce: () => Promise<AssistantMessage>;
  retry: RetryPolicy;
  signal?: AbortSignal;
  modelControl?: ModelControl;
}): Promise<AssistantMessage> {
  while (true) {
    options.signal?.throwIfAborted();
    const result = await retryAssistantCall(
      options.produce,
      options.retry,
      options.signal,
    );
    if (!options.modelControl?.isRequestFailure(result)) return result;
    await options.modelControl.recoverSummary(result, options.signal);
  }
}

/** Resolve native virtual selections before sizing a standalone summary. */
export async function resolveSummaryModel(
  session: AgentSession,
  runtime: ModelRuntime,
  signal?: AbortSignal,
) {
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
      const result = await completeSummaryRequest({
        produce: async () => {
          requestSignal?.throwIfAborted();
          const attempt = await runtime.completeSimple(
            model,
            {
              systemPrompt: request.instructions,
              messages: [
                {
                  role: "user",
                  content:
                    (request.previousSummary
                      ? `Previous summary:\n${request.previousSummary}\n\n`
                      : "") + request.conversation,
                  timestamp: Date.now(),
                },
              ],
            },
            {
              // As in Pi's native summaries, let the provider fit the model's
              // output limit to this request's remaining context capacity.
              reasoning:
                model.reasoning && thinkingLevel !== "off"
                  ? thinkingLevel
                  : undefined,
              cacheRetention: "none",
              sessionId: manager.getSessionId(),
              signal: requestSignal,
            },
          );
          // Every returned attempt can be billed, including failures.
          manager.appendUsage(
            "research_summary",
            attempt.provider,
            attempt.model,
            attempt.usage,
          );
          return attempt;
        },
        retry: settings.getRetrySettings(),
        signal: requestSignal,
        modelControl: options.modelControl,
      });
      if (result.stopReason === "error") {
        throw new Error(result.errorMessage ?? "Summary request failed.");
      }
      if (result.stopReason === "length")
        throw new Error(
          "Summary generation reached its token limit; the incomplete summary was not saved.",
        );
      if (result.content.some((content) => content.type === "toolCall"))
        throw new Error("Summary generation attempted to call a tool.");
      if (result.stopReason === "aborted" && result.errorMessage)
        throw new Error(result.errorMessage, {
          cause: requestSignal?.aborted ? requestSignal.reason : undefined,
        });
      requestSignal?.throwIfAborted();
      if (result.stopReason === "aborted")
        throw new Error("Summary request cancelled.");
      return result.content
        .filter((content) => content.type === "text")
        .map((content) => content.text)
        .join("\n");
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

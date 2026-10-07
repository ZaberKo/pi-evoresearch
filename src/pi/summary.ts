import {
  convertToLlm,
  type AgentSession,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "../config/index.js";
import type { FrameworkConfig, Role } from "../protocol/index.js";
import type { Summarize } from "./context.js";
import { summarizeWithinWindow, summaryInput } from "./context-budget.js";

export interface SessionSummary {
  summarize: Summarize;
  summaryTokens: number;
  keepRecentTokens: number;
  /** Only fixed selections can constrain a later turn without routing it twice. */
  maxContextTokens?: number;
}

/** Resolve once per preparation: input limits and every summary piece use the same model. */
export async function prepareSessionSummary(options: {
  session: AgentSession;
  runtime: ModelRuntime;
  manager: SessionManager;
  role: Role;
  config: FrameworkConfig;
  summarize?: Summarize;
  signal?: AbortSignal;
}): Promise<SessionSummary> {
  const { session, runtime, manager, signal } = options;
  signal?.throwIfAborted();
  const selected = session.model;
  if (!selected) throw new Error("No Pi model is selected for summarization.");
  const { model, thinkingLevel } =
    selected.api === "pi-virtual"
      ? await runtime.resolveModel(selected, convertToLlm(session.messages), {
          reason: "direct",
          thinkingLevel: session.thinkingLevel,
          signal,
        })
      : { model: selected, thinkingLevel: session.thinkingLevel };
  signal?.throwIfAborted();
  const settings = session.settingsManager;
  const compaction = settings.getCompactionSettings(model);
  const requested =
    options.role === "worker"
      ? (options.config.roles.worker.inheritance_summary_tokens ??
        DEFAULT_CONFIG.roles.worker.inheritance_summary_tokens!)
      : Math.floor(compaction.reserveTokens * 0.8);
  const summaryTokens = Math.min(
    requested,
    model.maxTokens > 0 ? model.maxTokens : Infinity,
  );
  const summarizeOnce: Summarize =
    options.summarize ??
    (async (request) => {
      const requestSignal = request.signal ?? signal;
      const result = await retryAssistantCall(
        async () => {
          requestSignal?.throwIfAborted();
          const attempt = await runtime.completeSimple(
            model,
            {
              systemPrompt: request.instructions,
              messages: [
                {
                  role: "user",
                  content: summaryInput(request),
                  timestamp: Date.now(),
                },
              ],
            },
            {
              maxTokens: Math.min(request.maxTokens, summaryTokens),
              reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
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
        settings.getRetrySettings(),
        requestSignal,
      );
      if (result.stopReason === "error")
        throw new Error(result.errorMessage ?? "Summary request failed.");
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
    summaryTokens,
    keepRecentTokens: compaction.keepRecentTokens,
    maxContextTokens:
      selected.api === "pi-virtual"
        ? undefined
        : model.contextWindow - compaction.reserveTokens,
    summarize: (request) =>
      summarizeWithinWindow(
        {
          ...request,
          maxTokens: Math.min(request.maxTokens, summaryTokens),
          signal:
            request.signal && signal
              ? AbortSignal.any([request.signal, signal])
              : (request.signal ?? signal),
        },
        summarizeOnce,
        model.contextWindow,
      ),
  };
}

import type {
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  contentText,
  createAssistantMessageEventStream,
  isContextOverflow,
  retryAssistantCall,
  type AssistantMessage,
  type Message,
  type RetryPolicy,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ModelControl } from "./model-control.js";

// The original summary may be followed by at most three corrective turns.
const maxCorrections = 3;

/**
 * Pi builds the summary prompt. This adapter owns its temporary correction
 * conversation, API recovery and accounting; it never runs generated tools.
 */
export function createSummaryStream(options: {
  runtime: ModelRuntime;
  manager: SessionManager;
  retry: RetryPolicy;
  signal?: AbortSignal;
  modelControl?: ModelControl;
  wrapModelStream?: (request: StreamFn) => StreamFn;
}): StreamFn {
  const nativeStream = options.runtime.streamSimple.bind(options.runtime);
  const stream = options.wrapModelStream?.(nativeStream) ?? nativeStream;
  return async (model, context, requestOptions) => {
    const signal =
      options.signal && requestOptions?.signal
        ? AbortSignal.any([options.signal, requestOptions.signal])
        : (options.signal ?? requestOptions?.signal);
    // Keep Pi's initial system/user messages intact. Corrections live only in
    // this call, including while an API failure waits for pause/resume.
    let conversation = { ...context, messages: [...context.messages] };
    for (let correction = 0; ;) {
      signal?.throwIfAborted();
      const result = await retryAssistantCall(
        async () => {
          signal?.throwIfAborted();
          // Each attempt uses the native Pi runtime and its configured auth.
          const attempt = await (
            await stream(model, conversation, { ...requestOptions, signal })
          ).result();
          // Failed attempts can be billed too. The compaction itself must not
          // count this usage a second time.
          options.manager.appendUsage(
            "research_summary",
            attempt.provider,
            attempt.model,
            attempt.usage,
          );
          // Cancellation can arrive while the runner returns the slot. Keep the
          // provider error before Pi turns a cancelled retry into a bare abort.
          if (
            signal?.aborted &&
            attempt.stopReason === "error" &&
            attempt.errorMessage
          )
            throw new Error(attempt.errorMessage, { cause: signal.reason });
          return attempt;
        },
        options.retry,
        signal,
      );
      // Preserve provider diagnostics when cancellation also carries a reason.
      if (result.stopReason === "aborted" && result.errorMessage)
        throw new Error(result.errorMessage, {
          cause: signal?.aborted ? signal.reason : undefined,
        });
      signal?.throwIfAborted();
      if (result.stopReason === "aborted")
        throw new Error("Summary request cancelled.");
      if (
        (result.stopReason === "error" || result.stopReason === "length") &&
        isContextOverflow(result, model.contextWindow)
      ) {
        throw new Error(
          `Summary input exceeds the context window or request-size limit for ${model.provider}/${model.id} ` +
            `(configured context window: ${model.contextWindow} tokens). ` +
            `Use a model with a larger context window, or increase an incorrectly low context-window setting in the model/server configuration. ` +
            `Increasing the output-token limit alone will not fix an oversized input. ` +
            `Provider detail: ${result.errorMessage || `stopReason=${result.stopReason}, input=${result.usage.input}, cacheRead=${result.usage.cacheRead}, output=${result.usage.output}`}`,
        );
      }
      if (options.modelControl?.isRequestFailure(result)) {
        await options.modelControl.recoverSummary(result, signal);
        // API failures do not add a dialogue turn or consume a correction.
        continue;
      }
      // Let Pi report actual request/configuration failures, rather than
      // treating them as an empty summary and asking the model to fix them.
      if (result.stopReason === "error") return responseStream(result);

      const tools = result.content.filter((part) => part.type === "toolCall");
      const problems: string[] = [];
      if (result.stopReason === "length")
        problems.push(
          `The generation hit the token cap and the summary is incomplete ` +
            `(reported output: ${result.usage.output} tokens; model output limit: ${model.maxTokens} tokens). ` +
            `Rewrite the entire summary more concisely so it fits; do not continue the truncated fragment.`,
        );
      if (tools.length)
        problems.push(
          "You attempted to call a tool. This is a compaction request: tools are unavailable and no tool was executed.",
        );
      if (!contentText(result.content).trim())
        problems.push("Summary generation returned empty text.");
      if (!problems.length) return responseStream(result);
      if (correction === maxCorrections)
        throw new Error(
          `Summary generation failed after ${maxCorrections + 1} responses: ${problems.join(" ")}`,
        );

      const feedback: Message[] = [result];
      for (const tool of tools) {
        feedback.push({
          role: "toolResult",
          toolCallId: tool.id,
          toolName: tool.name,
          content: [
            {
              type: "text",
              text: "Tool not executed. This is a compaction request; return a summary without calling tools.",
            },
          ],
          isError: true,
          timestamp: Date.now(),
        });
      }
      feedback.push({
        role: "user",
        content: `${problems.join("\n")}\nReturn only a complete summary following the original format and additional focus.`,
        timestamp: Date.now(),
      });
      conversation = {
        ...conversation,
        messages: [...conversation.messages, ...feedback],
      };
      correction++;
    }
  };
}

function responseStream(result: AssistantMessage) {
  // Pi's summary generators consume result(), not streamed chat deltas.
  const response = createAssistantMessageEventStream();
  response.end(result);
  return response;
}

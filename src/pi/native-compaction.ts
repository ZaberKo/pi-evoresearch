import {
  compact,
  type AgentSession,
  type ExtensionFactory,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { ModelControl } from "./model-control.js";
import { completeSummaryRequest, resolveSummaryModel } from "./summary.js";
import { errorMessage } from "../util.js";

const purpose = "evoresearch-native-compaction";
interface NativeCompactionDetails {
  purpose: typeof purpose;
  readFiles: string[];
  modifiedFiles: string[];
}

/** Keep Pi's default compaction, with the same API recovery as other summaries. */
export function nativeCompaction(options: {
  session: () => AgentSession;
  runtime: ModelRuntime;
  manager: SessionManager;
  modelControl: ModelControl;
  signal?: AbortSignal;
}): ExtensionFactory {
  return (pi) => {
    pi.on("session_before_compact", async (event) => {
      const signal = options.signal
        ? AbortSignal.any([options.signal, event.signal])
        : event.signal;
      try {
        const session = options.session();
        const previous = options.manager
          .buildSessionProjection()
          .entries.find(
            (entry) =>
              entry.sourceEntry.type === "compaction" && entry.messages.length,
          )?.sourceEntry;
        const details =
          previous?.type === "compaction"
            ? (previous.details as NativeCompactionDetails | undefined)
            : undefined;
        if (details?.purpose === purpose) {
          // Pi intentionally ignores file lists from generic extension summaries.
          // Ours used its native generator, so preserve those lists across compactions.
          for (const file of details.readFiles)
            event.preparation.fileOps.read.add(file);
          for (const file of details.modifiedFiles)
            event.preparation.fileOps.edited.add(file);
        }
        const { model, thinkingLevel } = await resolveSummaryModel(
          session,
          options.runtime,
          signal,
        );
        const stream: StreamFn = async (requested, context, requestOptions) => {
          const result = await completeSummaryRequest({
            produce: async () => {
              signal.throwIfAborted();
              // ModelRuntime supplies the same credentials and gated providers
              // as ordinary requests, without copying Pi's private auth logic.
              const attempt = await options.runtime.completeSimple(
                requested,
                context,
                { ...requestOptions, signal },
              );
              options.manager.appendUsage(
                "research_summary",
                attempt.provider,
                attempt.model,
                attempt.usage,
              );
              return attempt;
            },
            retry: session.settingsManager.getRetrySettings(),
            signal,
            modelControl: options.modelControl,
          });
          // compact() only consumes result(); no model deltas belong in chat.
          const response = createAssistantMessageEventStream();
          response.end(result);
          return response;
        };
        const result = await compact(
          event.preparation,
          model,
          undefined,
          undefined,
          event.customInstructions,
          signal,
          thinkingLevel,
          stream,
          undefined,
          undefined,
          undefined,
          options.manager.getSessionId(),
        );
        signal.throwIfAborted();
        return {
          // Every attempt is already recorded above, including a successful
          // split-turn prefix if a later request is cancelled. Count it once.
          compaction: {
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            tokensBefore: result.tokensBefore,
            details: {
              ...(result.details as Omit<NativeCompactionDetails, "purpose">),
              purpose,
            } satisfies NativeCompactionDetails,
          },
        };
      } catch (error) {
        if (!signal.aborted) {
          try {
            pi.appendEntry("evoresearch-compaction-error", {
              message: errorMessage(error),
              timestamp: Date.now(),
            });
          } catch {
            // Diagnostic persistence must not enable the native fallback.
          }
        }
        // Throwing an extension hook would let Pi fall back to a second,
        // unprotected summary request. Keep the failed context unchanged.
        return { cancel: true };
      }
    });
  };
}

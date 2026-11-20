import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  compact,
  type AgentSession,
  type ExtensionFactory,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ModelControl } from "./model-control.js";
import { resolveSummaryModel } from "./summary.js";
import { createSummaryStream } from "./summary-request.js";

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
  modelControl?: ModelControl;
  wrapModelStream?: (request: StreamFn) => StreamFn;
  signal?: AbortSignal;
  onError: (error: unknown, signal: AbortSignal) => void;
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
        const result = await compact(
          event.preparation,
          model,
          undefined,
          undefined,
          event.customInstructions,
          signal,
          thinkingLevel,
          createSummaryStream({
            runtime: options.runtime,
            manager: options.manager,
            retry: session.settingsManager.getRetrySettings(),
            signal,
            modelControl: options.modelControl,
            wrapModelStream: options.wrapModelStream,
          }),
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
        options.onError(error, signal);
        // Throwing an extension hook would let Pi fall back to a second,
        // unprotected summary request. Keep the failed context unchanged.
        return { cancel: true };
      }
    });
  };
}

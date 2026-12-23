import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import type { LLMSlots } from "./queue.js";
import { id, errorMessage, scheduleTimeout } from "../util.js";
export const LLM_CANCELLATION_GRACE_MS = 5_000;
export interface LLMRequestHandlerOptions {
  cancellationGraceMs?: number;
  waitBeforeRequest?: (signal?: AbortSignal) => Promise<void>;
  canRequest?: () => boolean;
  /** Escalate a stuck transport through its owning role's shutdown path. */
  onUnresponsiveCancellation?: (error: Error) => void;
  /** Close the owner when scheduling infrastructure can no longer be trusted. */
  onInfrastructureFailure?: (error: Error) => void;
}

/** Runner side. Holds a slot until the provider transport has settled. */
export class LLMRequestHandler {
  private readonly health = new AbortController();
  private readonly requestFailures = new WeakSet<AssistantMessage>();

  isRequestFailure = (message: AssistantMessage): boolean =>
    this.requestFailures.has(message);

  constructor(
    private readonly slots: LLMSlots,
    private readonly requestTimeoutMs: number,
    readonly stopSignal?: AbortSignal,
    private readonly options: LLMRequestHandlerOptions = {},
  ) {}

  private infrastructureFailure(error: unknown): Error {
    const failure = new Error(errorMessage(error), { cause: error });
    if (!this.health.signal.aborted) {
      // Cancel admission and existing transports before notifying the owner.
      // Pi treats these framework cancellations as terminal, without guessing
      // whether an accompanying provider error would otherwise be retryable.
      this.health.abort(failure);
      try {
        this.options.onInfrastructureFailure?.(failure);
      } catch (notificationError) {
        failure.message +=
          "\nFailed to notify the LLM request owner: " +
          errorMessage(notificationError);
      }
    }
    return failure;
  }

  /** A cancelled transport still owns its slot until it actually settles. */
  private watchCancellation(signal: AbortSignal): () => void {
    const notify = this.options.onUnresponsiveCancellation;
    if (!notify) return () => {};
    let cancelGrace: (() => void) | undefined;
    const aborted = () => {
      cancelGrace = scheduleTimeout(
        this.options.cancellationGraceMs ?? LLM_CANCELLATION_GRACE_MS,
        () => {
          notify(
            new Error(
              errorMessage(signal.reason ?? "LLM request cancelled") +
                ". The provider did not finish after cancellation.",
              { cause: signal.reason },
            ),
          );
        },
      );
    };
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    return () => {
      signal.removeEventListener("abort", aborted);
      cancelGrace?.();
    };
  }

  async acquire(caller?: AbortSignal, subagentOrder = 0) {
    const signal = AbortSignal.any([
      this.health.signal,
      ...(caller ? [caller] : []),
      ...(this.stopSignal ? [this.stopSignal] : []),
    ]);
    for (;;) {
      signal.throwIfAborted();
      await this.options.waitBeforeRequest?.(signal);
      signal.throwIfAborted();
      const requestId = id();
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        try {
          await this.slots.release(requestId);
        } catch (error) {
          throw this.infrastructureFailure(error);
        }
      };

      // The release is sent on the same ordered channel. Cancellation racing
      // with a grant therefore removes either the queued or the active slot.
      let cancel!: () => void;
      const cancelled = new Promise<false>((resolve) => {
        cancel = () => resolve(false);
        signal.addEventListener("abort", cancel, { once: true });
      });
      let granted: boolean;
      try {
        granted = await Promise.race([
          this.slots.acquire(requestId, subagentOrder),
          cancelled,
        ]);
        if (typeof granted !== "boolean")
          throw new Error("Invalid LLM admission response");
      } catch (error) {
        signal.throwIfAborted();
        throw this.infrastructureFailure(error);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
      if (signal.aborted) {
        await release();
        signal.throwIfAborted();
      }
      if (!granted) continue;
      // The role or research may have paused while the IPC reply was in flight.
      try {
        if (this.options.canRequest?.() !== false) return release;
      } catch (error) {
        await release();
        throw this.infrastructureFailure(error);
      }
      await release();
    }
  }

  /** Apply research admission only to an explicitly owned model stream. */
  wrapStream = (request: StreamFn, subagentOrder = 0) => {
    return (...[model, context, options]: Parameters<StreamFn>) => {
      const stream = createAssistantMessageEventStream();
      let releaseStarted = false;
      const emitFailure = (
        errors: readonly unknown[],
        outcome?: AssistantMessage,
      ) => {
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          // The provider may have billed a partial or completed response before
          // cancellation or slot cleanup failed. Preserve that evidence.
          ...outcome,
          stopReason:
            options?.signal?.aborted ||
            this.stopSignal?.aborted ||
            this.health.signal.aborted
              ? "aborted"
              : "error",
          errorMessage: [
            ...new Set(
              [outcome?.errorMessage, ...errors.map(errorMessage)].filter(
                Boolean,
              ),
            ),
          ].join("\n"),
          timestamp: Date.now(),
        };
        if (message.stopReason === "error" && releaseStarted)
          this.requestFailures.add(message);
        stream.push({
          type: "error",
          reason: message.stopReason as "error" | "aborted",
          error: message,
        });
        stream.end(message);
      };
      void (async () => {
        let release: (() => Promise<void>) | undefined,
          cancelTimeout: (() => void) | undefined,
          stopWatching: (() => void) | undefined;
        let outcome: AssistantMessage | undefined;
        let terminal:
          | Extract<AssistantMessageEvent, { type: "done" | "error" }>
          | undefined;
        const failures: unknown[] = [];
        try {
          release = await this.acquire(options?.signal, subagentOrder);
          releaseStarted = true;
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            this.health.signal,
            ...(options?.signal ? [options.signal] : []),
            ...(this.stopSignal ? [this.stopSignal] : []),
          ]);
          cancelTimeout = scheduleTimeout(this.requestTimeoutMs, () =>
            controller.abort(new Error("LLM request timeout")),
          );
          signal.throwIfAborted();
          stopWatching = this.watchCancellation(signal);
          const source = await request(model, context, { ...options, signal });
          for await (const event of source) {
            // Keep the final result until the lease has been released.
            if (event.type === "done" || event.type === "error") {
              terminal = event;
              outcome = event.type === "done" ? event.message : event.error;
            } else if (!signal.aborted) stream.push(event);
          }
          outcome = await source.result();
          if (signal.aborted)
            throw signal.reason ?? new Error("LLM request cancelled");
        } catch (error) {
          failures.push(error);
        } finally {
          stopWatching?.();
          cancelTimeout?.();
          try {
            await release?.();
          } catch (error) {
            failures.push(
              new Error(
                "Failed to release LLM concurrency slot: " +
                  errorMessage(error),
                { cause: error },
              ),
            );
          }
        }
        if (failures.length || !outcome) {
          if (!failures.length)
            failures.push(new Error("Provider returned no response"));
          emitFailure(failures, outcome);
        } else {
          if (outcome.stopReason === "error") {
            this.requestFailures.add(outcome);
            if (terminal?.type === "error")
              this.requestFailures.add(terminal.error);
          }
          if (terminal) stream.push(terminal);
          stream.end(outcome);
        }
      })().catch((error) => emitFailure([error]));
      return stream;
    };
  };
}

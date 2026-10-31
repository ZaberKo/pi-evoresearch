import { and, count, eq, inArray } from "drizzle-orm";
import { llmRequests } from "../store/schema.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createAssistantMessageEventStream,
  type Provider,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Api,
  type DeferredHandle,
  type DeferredFetchOptions,
} from "@earendil-works/pi-ai";
import { Store } from "../store/index.js";
import { id, sleep, errorMessage, scheduleTimeout } from "../util.js";
import { processIdentity } from "../process/identity.js";
import { inspectProcess } from "../process/state.js";
type StreamMethod = "stream" | "streamSimple" | "fetchDeferred";
const nested = new AsyncLocalStorage<{
  provider: Provider;
  method: StreamMethod;
}>();
const MARK = Symbol.for("evoresearch.gated-provider");

export const LLM_CANCELLATION_GRACE_MS = 5_000;
export interface LLMSchedulerOptions {
  cancellationGraceMs?: number;
  waitBeforeRequest?: (signal?: AbortSignal) => Promise<void>;
  canRequest?: () => boolean;
  /** Escalate a stuck transport through its owning role's shutdown path. */
  onUnresponsiveCancellation?: (error: Error) => void;
  /** Close the owner when scheduling infrastructure can no longer be trusted. */
  onInfrastructureFailure?: (error: Error) => void;
}

export class LLMScheduler {
  private readonly health = new AbortController();
  private readonly requestFailures = new WeakSet<AssistantMessage>();

  isRequestFailure = (message: AssistantMessage): boolean =>
    this.requestFailures.has(message);

  constructor(
    readonly store: Store,
    readonly researchId: string,
    readonly source: string,
    readonly stopSignal?: AbortSignal,
    private readonly options: LLMSchedulerOptions = {},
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

  private infrastructure<T>(operation: () => T, signal?: AbortSignal): T {
    try {
      return operation();
    } catch (error) {
      // Closing an owner can dispose its connection while a queued request is
      // still draining. That normal cancellation is not a new scheduler fault.
      if (this.store.closed && signal?.aborted) throw signal.reason;
      throw this.infrastructureFailure(error);
    }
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

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal = AbortSignal.any([
      this.health.signal,
      ...(signal ? [signal] : []),
      ...(this.stopSignal ? [this.stopSignal] : []),
    ]);
    signal.throwIfAborted();
    if (this.store.closed)
      throw this.infrastructureFailure(
        new Error("Research scheduler store is closed."),
      );
    await this.options.waitBeforeRequest?.(signal);
    await this.reconcile(signal);
    const requestId = id();
    let start: string | null;
    try {
      start = await processIdentity(process.pid);
    } catch (error) {
      signal.throwIfAborted();
      throw this.infrastructureFailure(error);
    }
    signal.throwIfAborted();
    if (!start)
      throw this.infrastructureFailure(
        new Error("Cannot verify request owner"),
      );
    const ownerStart = start;
    let queued = false;
    const permitted = () =>
      this.store.getResearch(this.researchId).status !== "paused" &&
      this.options.canRequest?.() !== false;
    const dequeue = () => {
      if (!queued) return;
      this.infrastructure(
        () =>
          this.store.orm
            .delete(llmRequests)
            .where(
              and(
                eq(llmRequests.id, requestId),
                eq(llmRequests.status, "queued"),
              ),
            )
            .run(),
        signal,
      );
      queued = false;
    };
    let acquired = false;
    try {
      while (!acquired) {
        signal.throwIfAborted();
        // A suspended source must not remain first in the shared admission queue.
        // Never await a model gate while holding an ungranted queue position.
        if (!permitted()) {
          dequeue();
          await this.options.waitBeforeRequest?.(signal);
          if (!permitted()) await sleep(40);
          continue;
        }
        if (!queued) {
          this.infrastructure(
            () =>
              this.store.orm
                .insert(llmRequests)
                .values({
                  id: requestId,
                  research_id: this.researchId,
                  owner_pid: process.pid,
                  owner_start_identity: ownerStart,
                  source: this.source,
                  status: "queued",
                  created_at: Date.now(),
                })
                .run(),
            signal,
          );
          queued = true;
        }
        acquired = this.infrastructure(
          () =>
            this.store.immediate(() => {
              const research = this.store.getResearch(this.researchId);
              if (
                research.status === "paused" ||
                this.options.canRequest?.() === false
              )
                return false;
              const active = this.store.orm
                .select({ n: count() })
                .from(llmRequests)
                .where(
                  and(
                    eq(llmRequests.research_id, this.researchId),
                    eq(llmRequests.status, "active"),
                  ),
                )
                .get()!.n;
              const limit =
                research.config.effective.llm.max_concurrent_requests;
              if (limit !== null && active >= limit) return false;
              const rows = this.store.orm
                .select({
                  id: llmRequests.id,
                  source: llmRequests.source,
                  created_at: llmRequests.created_at,
                })
                .from(llmRequests)
                .where(
                  and(
                    eq(llmRequests.research_id, this.researchId),
                    eq(llmRequests.status, "queued"),
                  ),
                )
                .orderBy(llmRequests.created_at, llmRequests.id)
                .all();
              const lastServed = new Map<string, number>();
              for (const row of rows)
                if (!lastServed.has(row.source))
                  lastServed.set(
                    row.source,
                    this.store.metadata<number>(
                      "llm_last_source/" + this.researchId + "/" + row.source,
                    ) ?? 0,
                  );
              const eligible = rows.sort(
                (a, b) =>
                  lastServed.get(a.source)! - lastServed.get(b.source)! ||
                  a.created_at - b.created_at ||
                  a.id.localeCompare(b.id),
              );
              if (eligible[0]?.id !== requestId) return false;
              this.store.orm
                .update(llmRequests)
                .set({ status: "active" })
                .where(
                  and(
                    eq(llmRequests.id, requestId),
                    eq(llmRequests.status, "queued"),
                  ),
                )
                .run();
              const sequence =
                (this.store.metadata<number>(
                  "llm_schedule_sequence/" + this.researchId,
                ) ?? 0) + 1;
              this.store.setMetadata(
                "llm_schedule_sequence/" + this.researchId,
                sequence,
              );
              this.store.setMetadata(
                "llm_last_source/" + this.researchId + "/" + this.source,
                sequence,
              );
              return true;
            }),
          signal,
        );
        if (!acquired) await sleep(40);
      }
    } catch (error) {
      if (!this.store.closed) {
        try {
          this.infrastructure(() =>
            this.store.orm
              .delete(llmRequests)
              .where(
                and(
                  eq(llmRequests.id, requestId),
                  eq(llmRequests.status, "queued"),
                ),
              )
              .run(),
          );
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            errorMessage(error) +
              "\nFailed to remove queued LLM request: " +
              errorMessage(cleanupError),
            { cause: error },
          );
        }
      }
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Bounded owner shutdown may dispose this connection before a provider
      // which ignored cancellation finally returns. An unexpected closed
      // connection cannot establish successful release of a healthy request.
      if (this.store.closed) {
        if (signal.aborted) return;
        throw this.infrastructureFailure(
          new Error("Research scheduler store closed before slot release."),
        );
      }
      this.infrastructure(() =>
        this.store.orm
          .delete(llmRequests)
          .where(eq(llmRequests.id, requestId))
          .run(),
      );
    };
  }
  providerGate = (provider: Provider): Provider => {
    const existing = (provider as unknown as Record<symbol, unknown>)[MARK] as
      { scheduler: LLMScheduler; provider: Provider } | undefined;
    if (existing?.scheduler === this) return provider;
    if (existing) provider = existing.provider;
    const scheduler = this;
    const overrides = {
      stream: (
        model: Model<Api>,
        context: Parameters<Provider["streamSimple"]>[1],
        options?: Parameters<Provider["streamSimple"]>[2],
      ) => wrap("stream", model, context, options),
      streamSimple: (
        model: Model<Api>,
        context: Parameters<Provider["streamSimple"]>[1],
        options?: Parameters<Provider["streamSimple"]>[2],
      ) => wrap("streamSimple", model, context, options),
    };
    function wrap(
      method: StreamMethod,
      model: Model<Api>,
      context: Parameters<Provider["streamSimple"]>[1] | DeferredHandle,
      options?: Parameters<Provider["streamSimple"]>[2] | DeferredFetchOptions,
    ) {
      const outer = nested.getStore();
      if (
        outer?.provider === provider &&
        outer.method === "streamSimple" &&
        method === "stream"
      )
        return provider.stream(
          model,
          context as Parameters<Provider["streamSimple"]>[1],
          options,
        );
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
            scheduler.stopSignal?.aborted ||
            scheduler.health.signal.aborted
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
          scheduler.requestFailures.add(message);
        stream.push({
          type: "error",
          reason: message.stopReason as "error" | "aborted",
          error: message,
        });
        stream.end(message);
      };
      void (async () => {
        let release: (() => void) | undefined,
          cancelTimeout: (() => void) | undefined,
          stopWatching: (() => void) | undefined;
        let outcome: AssistantMessage | undefined;
        let terminal:
          | Extract<AssistantMessageEvent, { type: "done" | "error" }>
          | undefined;
        const failures: unknown[] = [];
        try {
          release = await scheduler.acquire(options?.signal);
          releaseStarted = true;
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            scheduler.health.signal,
            ...(options?.signal ? [options.signal] : []),
            ...(scheduler.stopSignal ? [scheduler.stopSignal] : []),
          ]);
          cancelTimeout = scheduleTimeout(
            scheduler.infrastructure(
              () =>
                scheduler.store.getResearch(scheduler.researchId).config
                  .effective.llm.request_timeout_seconds * 1000,
              signal,
            ),
            () => controller.abort(new Error("LLM request timeout")),
          );
          signal.throwIfAborted();
          await nested.run({ provider, method }, async () => {
            const source =
              method === "fetchDeferred"
                ? provider.fetchDeferred!(model, context as DeferredHandle, {
                    ...options,
                    signal,
                  })
                : provider[method](
                    model,
                    context as Parameters<Provider["streamSimple"]>[1],
                    { ...options, signal },
                  );
            // Notify the role independently of agent settlement: initialization
            // summaries use this same gate and may not yet have an agent loop.
            // This watcher never completes the stream or releases its lease.
            stopWatching = scheduler.watchCancellation(signal);
            for await (const event of source) {
              // A terminal event also resolves AssistantMessageEventStream.result().
              // Keep it until the slot release succeeds so database failures reach
              // this role as errors instead of unhandled rejections after success.
              if (event.type === "done" || event.type === "error") {
                terminal = event;
                // Preserve an observed response even if a provider wrapper's
                // iterator/result subsequently throws during transport teardown.
                outcome = event.type === "done" ? event.message : event.error;
              } else if (!signal.aborted) stream.push(event);
            }
            outcome = await source.result();
            stopWatching();
            stopWatching = undefined;
            if (signal.aborted)
              throw signal.reason ?? new Error("LLM request cancelled");
          });
        } catch (error) {
          failures.push(error);
        } finally {
          stopWatching?.();
          cancelTimeout?.();
          try {
            release?.();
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
            scheduler.requestFailures.add(outcome);
            if (terminal?.type === "error")
              scheduler.requestFailures.add(terminal.error);
          }
          if (terminal) stream.push(terminal);
          stream.end(outcome);
        }
      })().catch((error) => emitFailure([error]));
      return stream;
    }
    return new Proxy(provider, {
      get(target, key) {
        if (key === MARK) return { scheduler, provider };
        if (key === "stream" || key === "streamSimple") return overrides[key];
        if (key === "fetchDeferred" && target.fetchDeferred)
          return (
            model: Model<Api>,
            handle: DeferredHandle,
            options?: DeferredFetchOptions,
          ) => wrap("fetchDeferred", model, handle, options);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  async reconcile(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const owners = this.infrastructure(
      () =>
        this.store.orm
          .selectDistinct({
            owner_pid: llmRequests.owner_pid,
            owner_start_identity: llmRequests.owner_start_identity,
          })
          .from(llmRequests)
          .where(
            and(
              eq(llmRequests.research_id, this.researchId),
              inArray(llmRequests.status, ["active", "queued"]),
            ),
          )
          .all(),
      signal,
    );
    for (const owner of owners) {
      let state: Awaited<ReturnType<typeof inspectProcess>>;
      try {
        state = await inspectProcess(
          owner.owner_pid,
          owner.owner_start_identity,
        );
      } catch (error) {
        signal?.throwIfAborted();
        throw this.infrastructureFailure(error);
      }
      signal?.throwIfAborted();
      if (state !== "exited") continue;
      this.infrastructure(
        () =>
          this.store.orm
            .delete(llmRequests)
            .where(
              and(
                eq(llmRequests.research_id, this.researchId),
                eq(llmRequests.owner_pid, owner.owner_pid),
                eq(
                  llmRequests.owner_start_identity,
                  owner.owner_start_identity,
                ),
                inArray(llmRequests.status, ["active", "queued"]),
              ),
            )
            .run(),
        signal,
      );
    }
  }
}

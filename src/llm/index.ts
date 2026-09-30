import { and, count, eq, inArray } from "drizzle-orm";
import { requests } from "../store/schema.js";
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
type StreamMethod = "stream" | "streamSimple" | "fetchDeferred";
const nested = new AsyncLocalStorage<{
  provider: Provider;
  method: StreamMethod;
}>();
const MARK = Symbol.for("evoresearch.gated-provider");
export class LLMScheduler {
  constructor(
    readonly store: Store,
    readonly researchId: string,
    readonly source: string,
    readonly stopSignal?: AbortSignal,
  ) {}
  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal = this.stopSignal
      ? signal
        ? AbortSignal.any([signal, this.stopSignal])
        : this.stopSignal
      : signal;
    if (signal?.aborted) throw new Error("Research is closing.");
    if (this.store.closed)
      throw new Error("Research scheduler store is closed.");
    await this.reconcile();
    const requestId = id();
    const start = await processIdentity(process.pid);
    if (!start) throw new Error("Cannot verify request owner");
    this.store.orm
      .insert(requests)
      .values({
        id: requestId,
        research_id: this.researchId,
        owner_pid: process.pid,
        owner_start: start,
        source: this.source,
        state: "queued",
        created_at: Date.now(),
      })
      .run();
    let acquired = false;
    try {
      while (!acquired) {
        if (signal?.aborted) throw new Error("Request cancelled while queued");
        acquired = this.store.immediate(() => {
          const research = this.store.getResearch(this.researchId);
          const active = this.store.orm
            .select({ n: count() })
            .from(requests)
            .where(
              and(
                eq(requests.research_id, this.researchId),
                eq(requests.state, "active"),
              ),
            )
            .get()!.n;
          if (active >= research.config.effective.llm.max_concurrent_requests)
            return false;
          const rows = this.store.orm
            .select({
              id: requests.id,
              source: requests.source,
              created_at: requests.created_at,
            })
            .from(requests)
            .where(
              and(
                eq(requests.research_id, this.researchId),
                eq(requests.state, "queued"),
              ),
            )
            .orderBy(requests.created_at, requests.id)
            .all();
          const lastServed = new Map<string, number>();
          for (const row of rows)
            if (!lastServed.has(row.source))
              lastServed.set(
                row.source,
                this.store.setting<number>(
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
            .update(requests)
            .set({ state: "active", started_at: Date.now() })
            .where(
              and(eq(requests.id, requestId), eq(requests.state, "queued")),
            )
            .run();
          const sequence =
            (this.store.setting<number>(
              "llm_schedule_sequence/" + this.researchId,
            ) ?? 0) + 1;
          this.store.setSetting(
            "llm_schedule_sequence/" + this.researchId,
            sequence,
          );
          this.store.setSetting(
            "llm_last_source/" + this.researchId + "/" + this.source,
            sequence,
          );
          return true;
        });
        if (!acquired) await sleep(40);
      }
    } catch (e) {
      if (!this.store.closed)
        this.store.orm
          .update(requests)
          .set({ state: "cancelled", ended_at: Date.now() })
          .where(and(eq(requests.id, requestId), eq(requests.state, "queued")))
          .run();
      throw e;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Bounded owner shutdown may dispose this connection before a provider
      // which ignored cancellation finally returns. Its research shutdown already
      // records interrupted slots. Never write through a closed connection.
      if (this.store.closed) return;
      try {
        this.store.orm
          .update(requests)
          .set({ state: "done", ended_at: Date.now() })
          .where(and(eq(requests.id, requestId), eq(requests.state, "active")))
          .run();
      } catch (error) {
        // Preserve the error, but relinquish capacity if cancellation can still
        // be recorded. A failed role must not permanently occupy a live host slot.
        try {
          this.store.orm
            .update(requests)
            .set({ state: "cancelled", ended_at: Date.now() })
            .where(
              and(eq(requests.id, requestId), eq(requests.state, "active")),
            )
            .run();
        } catch (cancelError) {
          throw new Error(
            errorMessage(error) +
              "; cancellation also failed: " +
              errorMessage(cancelError),
          );
        }
        throw error;
      }
    };
  }
  providerGate = (provider: Provider): Provider => {
    const existing = (provider as unknown as Record<symbol, unknown>)[MARK] as
      | { scheduler: LLMScheduler; provider: Provider }
      | undefined;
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
      const emitFailure = (error: unknown, outcome?: AssistantMessage) => {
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
            options?.signal?.aborted || scheduler.stopSignal?.aborted
              ? "aborted"
              : "error",
          errorMessage: errorMessage(error),
          timestamp: Date.now(),
        };
        stream.push({
          type: "error",
          reason: message.stopReason as "error" | "aborted",
          error: message,
        });
        stream.end(message);
      };
      void (async () => {
        let release: (() => void) | undefined,
          cancelTimeout: (() => void) | undefined;
        let outcome: AssistantMessage | undefined;
        let terminal:
          | Extract<AssistantMessageEvent, { type: "done" | "error" }>
          | undefined;
        let failure: unknown;
        let failed = false;
        try {
          release = await scheduler.acquire(options?.signal);
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            ...(options?.signal ? [options.signal] : []),
            ...(scheduler.stopSignal ? [scheduler.stopSignal] : []),
          ]);
          cancelTimeout = scheduleTimeout(
            scheduler.store.getResearch(scheduler.researchId).config.effective
              .llm.request_timeout_seconds * 1000,
            () => controller.abort(new Error("LLM request timeout")),
          );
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
            for await (const event of source) {
              // A terminal event also resolves AssistantMessageEventStream.result().
              // Keep it until the slot release succeeds so database failures reach
              // this role as errors instead of unhandled rejections after success.
              if (event.type === "done" || event.type === "error")
                terminal = event;
              else if (!signal.aborted) stream.push(event);
            }
            outcome = await source.result();
            if (signal.aborted)
              throw signal.reason ?? new Error("LLM request cancelled");
          });
        } catch (error) {
          failed = true;
          failure = error;
        } finally {
          cancelTimeout?.();
          try {
            release?.();
          } catch (error) {
            failed = true;
            failure = new Error(
              "Failed to release LLM concurrency slot: " + errorMessage(error),
            );
          }
        }
        if (failed || !outcome) {
          emitFailure(
            failure ?? new Error("Provider returned no response"),
            outcome,
          );
        } else {
          if (terminal) stream.push(terminal);
          stream.end(outcome);
        }
      })().catch(emitFailure);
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
  async reconcile(): Promise<void> {
    const owners = this.store.orm
      .selectDistinct({
        owner_pid: requests.owner_pid,
        owner_start: requests.owner_start,
      })
      .from(requests)
      .where(
        and(
          eq(requests.research_id, this.researchId),
          inArray(requests.state, ["active", "queued"]),
        ),
      )
      .all();
    for (const owner of owners) {
      const actual = await processIdentity(owner.owner_pid);
      if (actual === owner.owner_start) continue;
      if (actual === null) {
        try {
          process.kill(owner.owner_pid, 0);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        }
      }
      this.store.orm
        .update(requests)
        .set({ state: "cancelled", ended_at: Date.now() })
        .where(
          and(
            eq(requests.research_id, this.researchId),
            eq(requests.owner_pid, owner.owner_pid),
            eq(requests.owner_start, owner.owner_start),
            inArray(requests.state, ["active", "queued"]),
          ),
        )
        .run();
    }
  }
}

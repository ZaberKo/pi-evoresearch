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
import {
  id,
  processIdentity,
  sleep,
  errorMessage,
  scheduleTimeout,
} from "../util.js";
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
    this.store.db
      .prepare(
        "INSERT INTO requests(id,research_id,owner_pid,owner_start,source,state,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        requestId,
        this.researchId,
        process.pid,
        start,
        this.source,
        "queued",
        Date.now(),
      );
    let acquired = false;
    try {
      while (!acquired) {
        if (signal?.aborted) throw new Error("Request cancelled while queued");
        acquired = this.store.immediate(() => {
          const configuredLimit = this.store.setting<number>("llm_limit");
          const fallbackResearch =
            configuredLimit === undefined
              ? this.store.getResearch(this.researchId)
              : undefined;
          const globalLimit =
            configuredLimit ?? fallbackResearch!.config.global_limit;
          const activeByResearch = new Map(
            (
              this.store.db
                .prepare(
                  "SELECT research_id,COUNT(*) n FROM requests WHERE state='active' GROUP BY research_id",
                )
                .all() as { research_id: string; n: number }[]
            ).map((row) => [row.research_id, row.n]),
          );
          const activeTotal = [...activeByResearch.values()].reduce(
            (total, count) => total + count,
            0,
          );
          if (activeTotal >= globalLimit) return false;
          const rows = this.store.db
            .prepare(
              "SELECT id,research_id,source,created_at FROM requests WHERE state='queued' ORDER BY created_at,id",
            )
            .all() as {
            id: string;
            research_id: string;
            source: string;
            created_at: number;
          }[];
          // These maps last only for this transaction. Read each research/source
          // once so a long queue does not repeat SQL while filtering or sorting.
          const researches = new Map<
            string,
            {
              eligible: boolean;
              lastServed: number;
              sources: Map<string, number>;
            }
          >();
          for (const row of rows) {
            let scheduling = researches.get(row.research_id);
            if (!scheduling) {
              const research =
                fallbackResearch?.research_id === row.research_id
                  ? fallbackResearch
                  : this.store.getResearch(row.research_id);
              scheduling = {
                eligible:
                  research.config.research_limit === null ||
                  (activeByResearch.get(row.research_id) ?? 0) <
                    research.config.research_limit,
                lastServed:
                  this.store.setting<number>(
                    "llm_last_research/" + row.research_id,
                  ) ?? 0,
                sources: new Map(),
              };
              researches.set(row.research_id, scheduling);
            }
            if (scheduling.eligible && !scheduling.sources.has(row.source))
              scheduling.sources.set(
                row.source,
                this.store.setting<number>(
                  "llm_last_source/" + row.research_id + "/" + row.source,
                ) ?? 0,
              );
          }
          const eligible = rows.filter(
            (row) => researches.get(row.research_id)!.eligible,
          );
          // Round-robin across researches, then sources. Each source remains FIFO.
          eligible.sort((a, b) => {
            const aResearch = researches.get(a.research_id)!;
            const bResearch = researches.get(b.research_id)!;
            const researchOrder = aResearch.lastServed - bResearch.lastServed;
            if (researchOrder) return researchOrder;
            if (a.research_id !== b.research_id)
              return a.created_at - b.created_at || a.id.localeCompare(b.id);
            const sourceOrder =
              aResearch.sources.get(a.source)! -
              bResearch.sources.get(b.source)!;
            return (
              sourceOrder ||
              a.created_at - b.created_at ||
              a.id.localeCompare(b.id)
            );
          });
          if (eligible[0]?.id !== requestId) return false;
          this.store.db
            .prepare(
              "UPDATE requests SET state='active',started_at=? WHERE id=? AND state='queued'",
            )
            .run(Date.now(), requestId);
          const sequence =
            (this.store.setting<number>("llm_schedule_sequence") ?? 0) + 1;
          this.store.setSetting("llm_schedule_sequence", sequence);
          this.store.setSetting(
            "llm_last_research/" + this.researchId,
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
        this.store.db
          .prepare(
            "UPDATE requests SET state='cancelled',ended_at=? WHERE id=? AND state='queued'",
          )
          .run(Date.now(), requestId);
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
        this.store.db
          .prepare(
            "UPDATE requests SET state='done',ended_at=? WHERE id=? AND state='active'",
          )
          .run(Date.now(), requestId);
      } catch (error) {
        // Preserve the error, but relinquish capacity if cancellation can still
        // be recorded. A failed role must not permanently occupy a live host slot.
        try {
          this.store.db
            .prepare(
              "UPDATE requests SET state='cancelled',ended_at=? WHERE id=? AND state='active'",
            )
            .run(Date.now(), requestId);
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
      const emitFailure = (error: unknown) => {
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
          emitFailure(failure ?? new Error("Provider returned no response"));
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
    const owners = this.store.db
      .prepare(
        "SELECT DISTINCT owner_pid,owner_start FROM requests WHERE state IN ('active','queued')",
      )
      .all() as { owner_pid: number; owner_start: string }[];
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
      this.store.db
        .prepare(
          "UPDATE requests SET state='cancelled',ended_at=? WHERE owner_pid=? AND owner_start=? AND state IN ('active','queued')",
        )
        .run(Date.now(), owner.owner_pid, owner.owner_start);
    }
  }
}

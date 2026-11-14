import type {
  AgentSession,
  AgentSessionEvent,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { errorMessage } from "../util.js";

/** Preserve hook failures while Pi's cancel result prevents a fallback request. */
export class CompactionErrors {
  private failure?: { error: Error; signal: AbortSignal };

  constructor(
    private readonly manager: SessionManager,
    private readonly ownerSignal?: AbortSignal,
  ) {}

  private current(): Error | undefined {
    if (this.ownerSignal?.aborted || this.failure?.signal.aborted) return;
    return this.failure?.error;
  }

  readonly record = (error: unknown, signal: AbortSignal): void => {
    if (signal.aborted || this.ownerSignal?.aborted) return;
    const failure =
      error instanceof Error ? error : new Error(errorMessage(error));
    this.failure = { error: failure, signal };
    try {
      this.manager.appendCustomEntry("evoresearch-compaction-error", {
        message: failure.message,
        timestamp: Date.now(),
      });
    } catch {
      // Failure to persist diagnostics must not enable Pi's default fallback.
    }
  };

  readonly observe = (event: AgentSessionEvent): void => {
    if (event.type === "compaction_start") this.failure = undefined;
  };

  /** Framework subscribers receive the failure reason; native events are untouched. */
  subscribe(
    session: AgentSession,
    listener: Parameters<AgentSession["subscribe"]>[0],
  ): () => void {
    return session.subscribe((event) => {
      const failure = this.current();
      if (
        event.type === "compaction_end" &&
        event.aborted &&
        !event.result &&
        failure
      ) {
        const prefix =
          event.reason === "manual"
            ? "Compaction failed"
            : event.reason === "overflow"
              ? "Context overflow recovery failed"
              : "Auto-compaction failed";
        listener({
          ...event,
          aborted: false,
          errorMessage: `${prefix}: ${failure.message}`,
        });
      } else listener(event);
    });
  }

  /** Run inside input admission, so a queued or unrelated operation cannot reuse an old error. */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.failure = undefined;
    try {
      return await operation();
    } catch (error) {
      throw this.current() ?? error;
    }
  }
}

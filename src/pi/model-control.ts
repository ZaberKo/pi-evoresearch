import type {
  AgentSession,
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  isContextOverflow,
  type AssistantMessage,
} from "@earendil-works/pi-ai";

/** Keeps a failed model step inside its original Pi run until the owner resumes it. */
export class ModelControl {
  private recovery: Promise<void> | undefined;
  private session?: AgentSession;
  private unsubscribe?: () => void;

  constructor(
    private readonly options: {
      signal: AbortSignal;
      waitBeforeRequest: (signal?: AbortSignal) => Promise<void>;
      isRequestFailure: (message: AssistantMessage) => boolean;
      recover: (
        message: AssistantMessage,
        operation: string,
        signal?: AbortSignal,
      ) => Promise<void>;
      beforeRequest?: () => Promise<void>;
      changed?: () => void;
      onError: (error: unknown) => void;
    },
  ) {}

  private signal(signal?: AbortSignal) {
    return signal
      ? AbortSignal.any([signal, this.options.signal])
      : this.options.signal;
  }

  isRequestFailure(message: AssistantMessage): boolean {
    return (
      message.stopReason === "error" &&
      this.options.isRequestFailure(message) &&
      !isContextOverflow(
        message,
        this.session?.routedModel?.model.contextWindow ??
          this.session?.model?.contextWindow ??
          0,
      )
    );
  }

  async recoverSummary(
    message: AssistantMessage,
    signal?: AbortSignal,
  ): Promise<void> {
    this.options.signal.throwIfAborted();
    await this.options.recover(message, "summary", this.signal(signal));
    this.options.signal.throwIfAborted();
  }

  attach(session: AgentSession, manager: SessionManager): void {
    this.session = session;
    this.unsubscribe = session.subscribe((event) => {
      if (
        event.type !== "agent_end" ||
        event.willRetry ||
        this.recovery ||
        this.options.signal.aborted
      )
        return;
      const failed = event.messages.findLast(
        (message) => message.role === "assistant",
      );
      if (failed?.role !== "assistant" || !this.isRequestFailure(failed))
        return;
      const entry = manager
        .getBranch()
        .findLast((item) => item.type === "message" && item.message === failed);
      if (!entry) {
        this.options.onError(
          new Error("Failed model response has no session entry"),
        );
        return;
      }
      // Pi decides whether to consume a queued follow-up as soon as agent_end
      // returns. Restore the failed step's input before waiting for the RPC.
      // The original attempt, including its usage, stays in the raw session.
      try {
        manager.appendContextEdit(entry.id, null);
        session.refreshContext();
        this.options.changed?.();
        this.recovery = this.options.recover(failed, "model_request");
        void this.recovery.catch(this.options.onError);
      } catch (error) {
        this.options.onError(error);
      }
    });
    const previous = session.agent.prepareRequest;
    session.agent.prepareRequest = async (request, signal) => {
      await this.ready(signal);
      await this.options.beforeRequest?.();
      await this.options.waitBeforeRequest(this.signal(signal));
      // Read Pi's canonical projection after waiting, including completed tools and new notices.
      return (await previous?.(request, signal)) ?? undefined;
    };
  }

  private async ready(signal?: AbortSignal): Promise<void> {
    const recovery = this.recovery;
    if (recovery) {
      await recovery;
      if (this.recovery === recovery) this.recovery = undefined;
    }
    await this.options.waitBeforeRequest(this.signal(signal));
  }

  readonly extension: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", async (event) => {
      if (!this.recovery || event.outcome !== "error") return;
      // ctx.signal is absent at this boundary. The owner's signal cancels the wait.
      await this.ready();
      return { entries: event.entries, continue: true };
    });
  };

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.session = undefined;
  }
}

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AssistantActivity } from "../delegation/activity.js";
import { SessionActivity } from "./session-activity.js";
import { withInputCancellation } from "./input-cancellation.js";

/** Serializes input preparation and compaction without blocking mid-turn steering. */
export class SessionInput {
  private admission: Promise<void> = Promise.resolve();
  private cancellation = new AbortController();
  private readonly contextChanges = new Set<Promise<unknown>>();
  private disposed = false;
  private closing?: Promise<void>;
  private readonly observer?: SessionActivity;

  constructor(
    private readonly session: AgentSession,
    private readonly activity: Pick<AssistantActivity, "ready">,
    private readonly runInScope: <T>(callback: () => T) => T,
    onActivityChange?: (active: boolean) => void,
  ) {
    if (onActivityChange)
      this.observer = new SessionActivity(session, onActivityChange);
  }

  private track<T>(work: () => Promise<T>): Promise<T> {
    return this.observer
      ? this.observer.run(work, this.cancellation.signal)
      : work();
  }

  private async readyForInput(check: () => void): Promise<void> {
    // Pi rejects prompts during compaction, including its cancellation cleanup.
    // Cancelled inputs need not wait for that cleanup to finish.
    while (this.session.isCompacting) {
      check();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private admit<T>(
    start: (admitted: () => void, check: () => void) => Promise<T>,
  ): Promise<T> {
    const signal = this.cancellation.signal;
    const check = () => {
      if (this.disposed) throw new Error("Research session is disposed.");
      signal.throwIfAborted();
    };
    const previous = this.admission;
    let admitted!: () => void;
    this.admission = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    return this.runInScope(async () => {
      try {
        check();
        // A plugin input hook can outlive cancellation. Release queued work
        // immediately, then reject that hook at the public preflight boundary.
        let cancelled!: () => void;
        try {
          await new Promise<void>((resolve, reject) => {
            cancelled = () => reject(signal.reason);
            signal.addEventListener("abort", cancelled, { once: true });
            void previous.then(resolve);
          });
        } finally {
          signal.removeEventListener("abort", cancelled);
        }
        await this.readyForInput(check);
        check();
        return await start(admitted, check);
      } finally {
        admitted();
      }
    });
  }

  readonly sendCustomMessage: AgentSession["sendCustomMessage"] = (...args) =>
    this.admit((admitted) => {
      const send = () => {
        const sending = this.session.sendCustomMessage(...args);
        // Native custom-message delivery synchronously starts or queues input.
        admitted();
        return sending;
      };
      return args[1]?.triggerTurn ? this.track(send) : send();
    });

  readonly promptWhenReady: AgentSession["prompt"] = (text, options) =>
    this.admit((admitted, check) =>
      this.track(async () => {
        let cancelledStart: Promise<void> | undefined;
        await withInputCancellation(check, () =>
          this.session.prompt(text, {
            ...options,
            preflightResult: (disposition) => {
              try {
                check();
                options?.preflightResult?.(disposition);
              } catch (error) {
                if (disposition !== "started") throw error;
                // Pi already owns an active run here. Cancel through its API;
                // throwing from this callback would bypass native settlement.
                cancelledStart = this.abortNativeWork().then(() => {
                  throw error;
                });
                void cancelledStart.catch(() => undefined);
                admitted();
                return;
              }
              admitted();
            },
          }),
        );
        await cancelledStart;
        check();
      }),
    );

  /** Append the entire notification batch before starting one model run. */
  readonly sendNotificationBatch = (
    messages: Parameters<AgentSession["sendCustomMessage"]>[0][],
  ): Promise<void> =>
    this.admit(async (admitted, check) => {
      if (
        !messages.length ||
        !this.session.isIdle ||
        this.session.agent.hasQueuedMessages()
      )
        return;
      for (const message of messages.slice(0, -1)) {
        check();
        await this.session.sendCustomMessage(message, { triggerTurn: false });
      }
      check();
      const sending = this.track(() =>
        this.session.sendCustomMessage(messages.at(-1)!, {
          triggerTurn: true,
          deliverAs: "followUp",
        }),
      );
      admitted();
      await sending;
    });

  readonly compactWhenIdle: AgentSession["compact"] = (instructions) => {
    return this.changeContextWhenIdle(() => this.session.compact(instructions));
  };

  /** Serialize a context reset with native input preparation and compaction. */
  changeContextWhenIdle<T>(
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    // Idle alone does not cover asynchronous input preparation or helpers
    // which still owe the role a result. Hold admission through compaction.
    const change = this.admit(async (_admitted, check) => {
      await this.session.waitForIdle();
      while (
        !this.disposed &&
        (this.session.isCompacting || !this.activity.ready(this.session.isIdle))
      ) {
        check();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      check();
      return this.track(() => work(this.cancellation.signal));
    });
    const tracked = change
      .catch(() => undefined)
      .finally(() => {
        this.contextChanges.delete(tracked);
      });
    this.contextChanges.add(tracked);
    return change;
  }

  private abortNativeWork(): Promise<void> {
    // Pi aborts the run, retry and summaries; shell execution has a separate API.
    this.session.abortBash();
    return this.session.abort();
  }

  abort(): Promise<void> {
    return this.runInScope(() => {
      this.cancellation.abort(new Error("Research input was aborted."));
      this.cancellation = new AbortController();
      // An input hook may never reach preflight after cancellation. New input
      // belongs to a new admission chain; old callbacks own only their gates.
      this.admission = Promise.resolve();
      return this.abortNativeWork();
    });
  }

  /** Cancel pending admission and drain native work before disposing plugins.
   * A blocked plugin input hook is rejected at preflight when it returns.
   */
  close(): Promise<void> {
    return this.runInScope(() => {
      if (this.closing) return this.closing;
      this.disposed = true;
      this.observer?.close();
      this.cancellation.abort(new Error("Research session is disposed."));
      const aborting = this.abortNativeWork();
      this.closing = (async () => {
        const outcomes = await Promise.allSettled([
          aborting,
          ...this.contextChanges,
        ]);
        const failed = outcomes.find(
          (outcome) => outcome.status === "rejected",
        );
        if (failed?.status === "rejected") throw failed.reason;
      })();
      return this.closing;
    });
  }
}

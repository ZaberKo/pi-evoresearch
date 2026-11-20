import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Input preparation is not always covered by Pi's native isIdle flag. */
export class SessionActivity {
  private inputs = 0;
  private active = false;
  private closed = false;
  private readonly unsubscribe?: () => void;

  constructor(
    private readonly session: Pick<AgentSession, "isIdle" | "subscribe">,
    private readonly changed?: (active: boolean) => void,
  ) {
    if (!changed) return;
    this.unsubscribe = session.subscribe((event) => {
      if (
        event.type === "agent_start" ||
        event.type === "agent_settled" ||
        event.type === "compaction_start" ||
        event.type === "compaction_end"
      )
        this.update();
    });
  }

  get hasInputs(): boolean {
    return this.inputs > 0;
  }

  private update(): void {
    if (this.closed) return;
    const active = this.hasInputs || !this.session.isIdle;
    if (active === this.active) return;
    this.active = active;
    this.changed?.(active);
  }

  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.inputs++;
    this.update();
    // Cancellation ends this input's activity even if a plugin hook ignores it.
    // Its eventual return must not release another input's activity.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.inputs--;
      this.update();
    };
    signal?.addEventListener("abort", finish, { once: true });
    try {
      return await work();
    } finally {
      signal?.removeEventListener("abort", finish);
      finish();
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
  }
}

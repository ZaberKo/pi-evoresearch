/** Each Agent launch owns one source, shared by its dialogue and summaries. */
export interface LLMSlots {
  /** False means the source was suspended. Recheck the model gate before retrying. */
  acquire(id: string): Promise<boolean>;
  release(id: string): void | Promise<void>;
}

type Waiting = (granted: boolean) => void;

interface Source {
  pending: Map<string, Waiting>;
  active: Set<string>;
  lastServed: number;
}

/** One Supervisor owns all slots for a single research. */
export class LLMQueue {
  private readonly waiting = new Set<Source>();
  private sequence = 0;
  private active = 0;

  constructor(private readonly limit: number | null) {}

  counts() {
    let queued = 0;
    for (const source of this.waiting) queued += source.pending.size;
    return { active: this.active, queued };
  }

  private drain() {
    while (this.limit === null || this.active < this.limit) {
      // Set order breaks ties by arrival. Each source's Map is FIFO.
      let next: Source | undefined;
      for (const source of this.waiting)
        if (!next || source.lastServed < next.lastServed) next = source;
      if (!next) return;
      const [id, grant] = next.pending.entries().next().value!;
      next.pending.delete(id);
      if (!next.pending.size) this.waiting.delete(next);
      next.lastServed = ++this.sequence;
      next.active.add(id);
      this.active++;
      grant(true);
    }
  }

  private defer(source: Source) {
    this.waiting.delete(source);
    for (const resolve of source.pending.values()) resolve(false);
    source.pending.clear();
  }

  suspend() {
    for (const source of this.waiting) this.defer(source);
  }

  openSource() {
    const source: Source = {
      pending: new Map(),
      active: new Set(),
      lastServed: 0,
    };
    let closed = false;
    return {
      acquire: (id: string) =>
        new Promise<boolean>((resolve, reject) => {
          if (closed) return reject(new Error("LLM request owner exited"));
          if (source.active.has(id) || source.pending.has(id))
            return reject(new Error("Duplicate LLM request ID"));
          source.pending.set(id, resolve);
          this.waiting.add(source);
          this.drain();
        }),
      release: (id: string) => {
        const pending = source.pending.get(id);
        if (pending) {
          source.pending.delete(id);
          if (!source.pending.size) this.waiting.delete(source);
          pending(false);
        } else if (source.active.delete(id)) {
          this.active--;
          this.drain();
        }
      },
      suspend: () => this.defer(source),
      // Only confirmed process exit can release an unsettled transport.
      close: () => {
        if (closed) return;
        closed = true;
        this.defer(source);
        this.active -= source.active.size;
        source.active.clear();
        this.drain();
      },
    };
  }
}

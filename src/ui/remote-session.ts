import { get, type Connection } from "../client.js";
import type { RemoteSessionUpdate } from "../runner/process-session.js";

export type LiveConversationPage = RemoteSessionUpdate;
type Cursor = { epoch: string; sequence: number };

export function liveConversation(
  connection: Connection,
  target: string,
  cursor?: Cursor,
  fullHistory = false,
): Promise<LiveConversationPage> {
  const query = new URLSearchParams({ target });
  if (fullHistory) query.set("view", "full");
  if (cursor) {
    query.set("epoch", cursor.epoch);
    query.set("after", String(cursor.sequence));
  }
  return get(connection, "/api/session-live?" + query);
}

/** One in-flight request; a reconnect or event gap always replaces from a snapshot. */
export class RemoteConversationFeed {
  private cursor: Cursor | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private resyncRequested = false;
  constructor(
    private connection: Connection,
    private target: string,
    private receive: (page: LiveConversationPage) => void,
    private failure: (error: unknown) => void,
    private fullHistory = false,
    private request = liveConversation,
  ) {
    void this.poll();
  }
  resync() {
    this.resyncRequested = true;
    this.cursor = undefined;
  }
  private async poll() {
    if (this.disposed) return;
    this.resyncRequested = false;
    try {
      const page = await this.request(
        this.connection,
        this.target,
        this.cursor,
        this.fullHistory,
      );
      if (this.disposed) return;
      if (this.resyncRequested) return;
      if (!page.live) {
        this.cursor = undefined;
        this.receive(page);
      } else if (page.reset) {
        this.receive(page);
        if (!this.resyncRequested)
          this.cursor = { epoch: page.epoch, sequence: page.sequence };
      } else {
        const current = this.cursor;
        let expected = (current?.sequence ?? 0) + 1;
        const valid =
          current &&
          current.epoch === page.epoch &&
          page.events.every(({ sequence }) => sequence === expected++) &&
          page.sequence === expected - 1;
        if (!valid) this.resync();
        else {
          this.receive(page);
          if (!this.resyncRequested)
            this.cursor = { epoch: page.epoch, sequence: page.sequence };
        }
      }
    } catch (error) {
      if (!this.disposed) {
        this.cursor = undefined;
        this.failure(error);
      }
    } finally {
      if (!this.disposed) {
        this.timer = setTimeout(() => void this.poll(), 250);
        this.timer.unref();
      }
    }
  }
  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

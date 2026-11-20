import type { ReviewerBackground } from "../pi/context.js";
import type { ChildProcess } from "node:child_process";
import type {
  AgentSessionEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionDisplay } from "../protocol/index.js";

export interface RemoteSessionSnapshot {
  entries: SessionEntry[];
  leaf_id?: string | null;
  cwd: string;
  path: string | null;
  system_prompt: string;
  display: SessionDisplay;
  compacting: boolean;
  commands: { name: string; description?: string }[];
  streaming_message?: AssistantMessage;
  pending_tool_calls: string[];
}
export interface RemoteSessionUpdate {
  live: boolean;
  epoch: string;
  sequence: number;
  reset?: RemoteSessionSnapshot;
  events: { sequence: number; event: AgentSessionEvent }[];
  display?: SessionDisplay;
  compacting?: boolean;
}
export type RoleProcessRequest =
  | { type: "session_snapshot"; id: number; full_history?: boolean }
  | { type: "role_abort"; reason: string };
export type RoleProcessEvent =
  | { type: "reviewer_context"; context: ReviewerBackground }
  | {
      type: "role_ready";
      guard_pid: number;
      guard_start_identity: string | null;
    }
  | { type: "session_ready" }
  | { type: "session_closed" }
  | { type: "session_reset"; sequence: number }
  | { type: "session_event"; sequence: number; event: AgentSessionEvent }
  | { type: "session_status"; display: SessionDisplay; compacting: boolean }
  | {
      type: "session_snapshot";
      id: number;
      sequence: number;
      snapshot?: RemoteSessionSnapshot;
      error?: string;
    }
  | { type: "role_complete"; error?: string };

/** Volatile deltas only. Pi's session file remains the durable transcript. */
export class RemoteSession {
  private sequence = 0;
  private ready = false;
  private closed = false;
  private display?: SessionDisplay;
  private compacting = false;
  private nextId = 0;
  private bufferedBytes = 0;
  private events: {
    sequence: number;
    event: AgentSessionEvent;
    bytes: number;
  }[] = [];
  private requests = new Map<
    number,
    {
      resolve(value: {
        sequence: number;
        snapshot: RemoteSessionSnapshot;
      }): void;
      reject(error: Error): void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(
    readonly epoch: string,
    private readonly child: Pick<ChildProcess, "send" | "connected">,
  ) {}

  receive(message: RoleProcessEvent): void {
    if (this.closed) return;
    if (message.type === "session_ready") this.ready = true;
    else if (message.type === "session_closed") this.close();
    else if (message.type === "session_reset") {
      if (message.sequence <= this.sequence) return;
      this.sequence = message.sequence;
      this.events = [];
      this.bufferedBytes = 0;
    } else if (message.type === "session_status") {
      this.display = message.display;
      this.compacting = message.compacting;
    } else if (message.type === "session_event") {
      if (message.sequence <= this.sequence) return;
      if (message.sequence !== this.sequence + 1) {
        this.events = [];
        this.bufferedBytes = 0;
      }
      this.sequence = message.sequence;
      const bytes = Buffer.byteLength(JSON.stringify(message.event));
      this.events.push({
        sequence: message.sequence,
        event: message.event,
        bytes,
      });
      this.bufferedBytes += bytes;
      while (this.events.length > 512 || this.bufferedBytes > 4 * 1024 * 1024) {
        this.bufferedBytes -= this.events.shift()!.bytes;
      }
    } else if (message.type === "session_snapshot") {
      const pending = this.requests.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      this.requests.delete(message.id);
      if (message.error || !message.snapshot)
        pending.reject(new Error(message.error ?? "Session is unavailable"));
      else
        pending.resolve({
          sequence: message.sequence,
          snapshot: message.snapshot,
        });
    }
  }
  status(): { display: SessionDisplay; compacting: boolean } | null {
    return this.ready && !this.closed && this.display
      ? { display: this.display, compacting: this.compacting }
      : null;
  }
  async read(
    after?: number,
    epoch?: string,
    fullHistory = false,
  ): Promise<RemoteSessionUpdate> {
    if (!this.ready || this.closed)
      return {
        live: false,
        epoch: this.epoch,
        sequence: this.sequence,
        events: [],
      };
    const oldest = this.events[0]?.sequence ?? this.sequence + 1;
    if (
      epoch !== this.epoch ||
      after === undefined ||
      after < oldest - 1 ||
      after > this.sequence
    ) {
      const response = await this.snapshot(fullHistory);
      return {
        live: true,
        epoch: this.epoch,
        sequence: response.sequence,
        reset: response.snapshot,
        events: [],
        display: response.snapshot.display,
        compacting: response.snapshot.compacting,
      };
    }
    return {
      live: true,
      epoch: this.epoch,
      sequence: this.sequence,
      events: this.events
        .filter((item) => item.sequence > after)
        .map(({ sequence, event }) => ({ sequence, event })),
      display: this.display,
      compacting: this.compacting,
    };
  }
  private snapshot(fullHistory: boolean): Promise<{
    sequence: number;
    snapshot: RemoteSessionSnapshot;
  }> {
    if (!this.child.connected || this.closed)
      return Promise.reject(new Error("Agent process disconnected"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error("Agent session snapshot timed out"));
      }, 10_000);
      this.requests.set(id, { resolve, reject, timeout });
      this.child.send(
        {
          type: "session_snapshot",
          id,
          full_history: fullHistory,
        } satisfies RoleProcessRequest,
        (error: Error | null) => {
          if (!error) return;
          const request = this.requests.get(id);
          if (!request) return;
          clearTimeout(request.timeout);
          this.requests.delete(id);
          reject(error);
        },
      );
    });
  }
  close(): void {
    this.closed = true;
    this.ready = false;
    this.events = [];
    this.bufferedBytes = 0;
    for (const pending of this.requests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("Agent session closed"));
    }
    this.requests.clear();
  }
}

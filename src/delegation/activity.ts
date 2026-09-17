import type {
  ExtensionFactory,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { id as requestId } from "../util.js";

const terminal = new Set([
  "completed",
  "stopped",
  "error",
  "aborted",
  "steered",
]);
const helperTools = new Set([
  "Agent",
  "get_subagent_result",
  "SubagentWorkflow",
]);
type HelperPhase =
  | "unknown"
  | "running"
  | "queued"
  | "awaiting_result"
  | "consumed";
type Details = Record<string, unknown>;
function object(value: unknown): Details {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Details)
    : {};
}
function notifications(details: unknown): Details[] {
  const value = object(details);
  return [
    value,
    ...(Array.isArray(value.others) ? value.others.map(object) : []),
  ];
}

/** Persisted workflow evidence; inherited parent work is never child ownership. */
export function workflowState(entries: SessionEntry[]): {
  pending: Set<string>;
  finished: Set<string>;
} {
  const pending = new Set<string>(),
    finished = new Set<string>();
  for (const entry of entries) {
    if (
      entry.type === "custom_message" &&
      entry.customType === "evoresearch-task"
    ) {
      pending.clear();
      finished.clear();
    }
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "SubagentWorkflow"
    ) {
      const taskId = object(entry.message.details).taskId;
      if (
        typeof taskId === "string" &&
        !entry.message.isError &&
        !finished.has(taskId)
      )
        pending.add(taskId);
    }
    if (
      entry.type === "custom_message" &&
      entry.customType === "subagent-notification"
    )
      for (const data of notifications(entry.details))
        if (typeof data.id === "string" && terminal.has(String(data.status))) {
          pending.delete(data.id);
          finished.add(data.id);
        }
  }
  return { pending, finished };
}

/** One instance observes ONE Session's public event bus and transcript.
 * Completion and delivery are different: a finished background helper still
 * owns work until its native notification or consumed tool result arrives.
 */
export class AssistantActivity {
  private readonly helpers = new Map<string, HelperPhase>();
  private readonly calls = new Map<
    string,
    {
      name: string;
      input: Details;
      resume?: { id: string; generation: number };
      read?: { id: string; generation: number; terminal: boolean };
    }
  >();
  private readonly results = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly delivered = new Set<string>();
  private readonly reads = new Map<
    string,
    { id: string; generation: number }
  >();
  private begin(id: string, phase: "unknown" | "queued" | "running") {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.delivered.delete(id);
    this.helpers.set(id, phase);
  }
  private readonly entries = new Set<string>();
  private readonly workflows = new Set<string>();
  private readonly finishedWorkflows = new Set<string>();
  private lastSessionId: string | undefined;
  private lastLeaf: string | null | undefined;
  constructor(readonly manager: () => SessionManager | undefined) {}

  private synchronize() {
    const manager = this.manager();
    if (!manager) return;
    const sessionId = manager.getSessionId(),
      leaf = manager.getLeafId();
    if (sessionId === this.lastSessionId && leaf === this.lastLeaf) return;
    this.lastSessionId = sessionId;
    this.lastLeaf = leaf;
    const branch = manager.getBranch();
    // Ignore parent history before the current role's task boundary.
    let boundary = -1;
    for (let i = 0; i < branch.length; i++) {
      const entry = branch[i]!;
      if (
        entry.type === "custom_message" &&
        entry.customType === "evoresearch-task"
      )
        boundary = i;
    }
    for (const entry of branch.slice(boundary + 1)) {
      if (this.entries.has(entry.id)) continue;
      this.entries.add(entry.id);
      if (entry.type === "message" && entry.message.role === "assistant")
        for (const part of entry.message.content)
          if (part.type === "toolCall")
            this.toolCall(part.id, part.name, part.arguments);
      if (entry.type === "message" && entry.message.role === "toolResult")
        this.applyToolResult(
          entry.message.toolCallId,
          entry.message.toolName,
          entry.message.details,
          entry.message.isError,
        );
      if (entry.type === "custom") {
        const data = object(entry.data);
        if (typeof data.id === "string") {
          if (
            entry.customType === "subagents:record" &&
            terminal.has(String(data.status))
          ) {
            // A terminal record can precede its Agent tool result. Replaying
            // a resumed run must distinguish it from the prior consumed run.
            const resumed = [...this.calls.values()].some(
              (call) =>
                call.resume !== undefined &&
                call.resume.id === data.id &&
                call.resume.generation ===
                  (this.generations.get(data.id as string) ?? 0),
            );
            if (this.helpers.get(data.id) === "consumed" && resumed)
              this.begin(data.id, "unknown");
            if (this.helpers.get(data.id) !== "consumed")
              this.helpers.set(
                data.id,
                this.delivered.has(data.id) ? "consumed" : "awaiting_result",
              );
          }
          if (entry.customType === "evoresearch-subagent-consumed")
            this.delivery(data.id, data.finished === true, false);
        }
      }
      if (
        entry.type === "custom_message" &&
        entry.customType === "subagent-notification"
      )
        for (const data of notifications(entry.details))
          if (
            typeof data.id === "string" &&
            terminal.has(String(data.status))
          ) {
            // Old queued notifications must not end a newly resumed live run.
            if (this.helpers.get(data.id) === "awaiting_result")
              this.helpers.set(data.id, "consumed");
            this.workflows.delete(data.id);
            this.finishedWorkflows.add(data.id);
          }
    }
  }

  lifecycle(
    kind: "created" | "started" | "completed" | "failed",
    data: unknown,
  ) {
    this.synchronize();
    const id = object(data).id;
    if (typeof id !== "string" || !id) return;
    if (kind === "started") {
      if (
        this.helpers.get(id) === "queued" ||
        this.helpers.get(id) === "unknown"
      )
        this.helpers.set(id, "running");
      else this.begin(id, "running");
    } else if (kind === "created") {
      // Fast completion can precede created; retain its undelivered result.
      if (this.helpers.get(id) === "unknown") this.helpers.set(id, "queued");
      else if (!this.helpers.has(id) || this.helpers.get(id) === "consumed")
        this.begin(id, "queued");
    } else
      this.helpers.set(
        id,
        this.delivered.has(id) ? "consumed" : "awaiting_result",
      );
  }

  toolCall(id: string, name: string, input: unknown) {
    this.synchronize();
    if (!helperTools.has(name) || this.calls.has(id) || this.results.has(id))
      return;
    const call: {
      name: string;
      input: Details;
      resume?: { id: string; generation: number };
      read?: { id: string; generation: number; terminal: boolean };
    } = { name, input: object(input) };
    const resume = object(input).resume;
    const reference =
      name === "Agent"
        ? resume
        : name === "get_subagent_result"
          ? call.input.agent_id
          : undefined;
    if (typeof reference === "string" && !this.helpers.has(reference))
      return {
        block: true,
        reason:
          "Research helpers require the concrete Agent ID for resume/get_subagent_result; handles cannot be resolved through the public protocol. Use the ID returned by Agent. Known IDs: " +
          ([...this.helpers.keys()].join(", ") || "none"),
      };
    if (name === "Agent" && typeof resume === "string") {
      call.resume = {
        id: resume,
        generation: this.generations.get(resume) ?? 0,
      };
    }
    if (
      name === "get_subagent_result" &&
      typeof call.input.agent_id === "string"
    ) {
      const agentId = call.input.agent_id;
      const phase = this.helpers.get(agentId);
      if (
        phase !== "awaiting_result" &&
        phase !== "consumed" &&
        call.input.wait !== true
      )
        return {
          block: true,
          reason:
            "This Agent has not finished. Use get_subagent_result({agent_id: " +
            JSON.stringify(agentId) +
            ", wait: true}), or let its completion notification arrive. Non-waiting reads cannot reliably confirm result delivery during completion.",
        };
      if (phase !== undefined)
        call.read = {
          id: agentId,
          generation: this.generations.get(agentId) ?? 0,
          terminal: phase === "awaiting_result" || phase === "consumed",
        };
    }
    // The pending tool call blocks settlement. Do not reopen the old helper
    // until resume succeeds: validation/guard failures must preserve its result.
    this.calls.set(id, call);
  }

  toolResult(
    id: string,
    name: string,
    details: unknown,
    _content: unknown,
    isError: boolean,
  ) {
    this.synchronize();
    this.applyToolResult(id, name, details, isError);
    const read = this.reads.get(id);
    this.reads.delete(id);
    return read;
  }

  private applyToolResult(
    id: string,
    name: string,
    details: unknown,
    isError: boolean,
  ) {
    if (!helperTools.has(name) || this.results.has(id)) return;
    this.results.add(id);
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (isError) return;
    const value = object(details);
    if (name === "SubagentWorkflow" && typeof value.taskId === "string") {
      if (!this.finishedWorkflows.has(value.taskId))
        this.workflows.add(value.taskId);
    }
    if (name === "Agent" && typeof value.agentId === "string") {
      const agentId = value.agentId;
      if (terminal.has(String(value.status)))
        this.helpers.set(agentId, "consumed");
      else {
        // "background" does not distinguish queued from running. Lifecycle
        // events do; retain unknown when no structured event was observed.
        const phase =
          value.status === "queued" || value.status === "running"
            ? value.status
            : "unknown";
        if (
          call?.resume?.id === agentId &&
          call.resume.generation === (this.generations.get(agentId) ?? 0)
        )
          this.begin(agentId, phase);
        else if (!this.helpers.has(agentId)) this.helpers.set(agentId, phase);
      }
    }
    if (name === "get_subagent_result") {
      const read = call?.read;
      if (
        read &&
        (read.terminal || call.input.wait === true) &&
        read.generation === (this.generations.get(read.id) ?? 0) &&
        this.helpers.get(read.id) === "awaiting_result"
      )
        this.reads.set(id, { id: read.id, generation: read.generation });
    }
  }

  /** Called only after the user requested a result and the plugin's public
   * consume RPC confirmed success. Never parse the result's human text. */
  confirmRead(read: { id: string; generation: number }): boolean {
    this.synchronize();
    if (
      read.generation !== (this.generations.get(read.id) ?? 0) ||
      this.helpers.get(read.id) !== "awaiting_result"
    )
      return false;
    this.delivery(read.id, true);
    return true;
  }

  private delivery(id: string, finished: boolean, persist = true) {
    this.delivered.add(id);
    if (finished || this.helpers.get(id) === "awaiting_result")
      this.helpers.set(id, "consumed");
    else if (!this.helpers.has(id)) this.helpers.set(id, "unknown");
    if (persist)
      this.manager()?.appendCustomEntry("evoresearch-subagent-consumed", {
        id,
        finished,
      });
  }

  externalQueued(reference: unknown) {
    this.synchronize();
    if (typeof reference === "string" && !this.helpers.has(reference))
      this.begin(reference, "queued");
  }

  rpcReply(method: "stop" | "consume", reference: unknown): () => void {
    const id = typeof reference === "string" ? reference : undefined;
    const generation = id === undefined ? undefined : this.generations.get(id);
    return () => {
      if (id !== undefined && generation === this.generations.get(id))
        this.rpcAccepted(method, id);
    };
  }

  // Upstream UI can stop a queued background helper without any event.
  // No public read-only status RPC exists. Keep such IDs pending until
  // a successful public stop/consume reply confirms them. Result retrieval is
  // initiated by the agent/user, never by this tracker or an elapsed-time guess.
  rpcAccepted(method: "stop" | "consume", reference: unknown) {
    this.synchronize();
    if (typeof reference !== "string") return;
    const id = reference;
    const phase = this.helpers.get(id);
    if (method === "consume" && phase !== undefined)
      this.delivery(
        id,
        phase === "awaiting_result" ||
          phase === "queued" ||
          phase === "consumed",
      );
    if (method === "stop" && phase === "queued") this.delivery(id, true);
    // stop on a running agent is only a cancellation request: wait for its
    // completed/failed event and actual result delivery.
  }

  count(): number {
    this.synchronize();
    return (
      this.calls.size +
      this.workflows.size +
      [...this.helpers.values()].filter((phase) => phase !== "consumed").length
    );
  }

  ready(nativeIdle: boolean): boolean {
    return nativeIdle && this.count() === 0;
  }
}

export function activityExtension(
  activity: AssistantActivity,
): ExtensionFactory {
  return (pi) => {
    const off: (() => void)[] = [];
    for (const kind of ["created", "started", "completed", "failed"] as const)
      off.push(
        pi.events.on("subagents:" + kind, (data) =>
          activity.lifecycle(kind, data),
        ),
      );
    off.push(
      pi.events.on("subagents:scheduled", (data) => {
        const scheduled = object(data);
        if (scheduled.type === "fired")
          activity.externalQueued(scheduled.agentId);
      }),
    );
    // Observe other extensions' explicit public RPC operations.
    const pending = new Set<() => void>();
    const ownRequests = new Set<string>();
    for (const method of ["spawn", "stop", "consume"] as const)
      off.push(
        pi.events.on("subagents:rpc:" + method, (data) => {
          const request = object(data);
          if (typeof request.requestId !== "string") return;
          if (ownRequests.has(request.requestId)) return;
          const accepted =
            method === "spawn"
              ? undefined
              : activity.rpcReply(method, request.agentId);
          const dispose = pi.events.on(
            "subagents:rpc:" + method + ":reply:" + request.requestId,
            (reply) => {
              dispose();
              pending.delete(dispose);
              if (object(reply).success !== true) return;
              if (method === "spawn")
                activity.externalQueued(object(object(reply).data).id);
              else accepted?.();
            },
          );
          pending.add(dispose);
        }),
      );
    off.push(() => {
      for (const dispose of pending) dispose();
      pending.clear();
    });
    pi.on("tool_call", (event) =>
      activity.toolCall(event.toolCallId, event.toolName, event.input),
    );
    pi.on("tool_result", (event) => {
      const read = activity.toolResult(
        event.toolCallId,
        event.toolName,
        event.details,
        event.content,
        event.isError,
      );
      if (!read) return;
      // get_subagent_result has no structured details in pi-subagents. Once a
      // known terminal result was requested, confirm delivery using its public
      // RPC. Non-waiting reads that began while running are never auto-consumed.
      const rid = requestId();
      const dispose = pi.events.on(
        "subagents:rpc:consume:reply:" + rid,
        (reply) => {
          dispose();
          pending.delete(dispose);
          if (object(reply).success === true) activity.confirmRead(read);
        },
      );
      pending.add(dispose);
      ownRequests.add(rid);
      try {
        pi.events.emit("subagents:rpc:consume", {
          requestId: rid,
          agentId: read.id,
        });
      } finally {
        ownRequests.delete(rid);
      }
    });
    pi.on("session_shutdown", () => {
      for (const dispose of off) dispose();
    });
  };
}

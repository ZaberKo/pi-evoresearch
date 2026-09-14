import type {
  ExtensionFactory,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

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
type HelperPhase = "running" | "queued" | "awaiting_result" | "consumed";
type Details = Record<string, unknown>;
function object(value: unknown): Details {
  return value && typeof value === "object" ? (value as Details) : {};
}
function text(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      const value = object(part);
      return value.type === "text" && typeof value.text === "string"
        ? [value.text]
        : [];
    })
    .join("\n");
}
function notifications(details: unknown): Details[] {
  const value = object(details);
  return [
    value,
    ...(Array.isArray(value.others) ? value.others.map(object) : []),
  ];
}

/** pi-subagents 0.19.0 returns no details from get_subagent_result. Keep its
 * public result-header parsing here; an unknown format is NOT completion.
 */
export function consumedAgentResult(
  content: unknown,
): { id: string; status: string } | undefined {
  const match =
    /^Agent: ([^\r\n]+)\r?\nType: [^\r\n]*? \| Status: (queued|running|completed|stopped|error|aborted|steered)(?=\s|\||\(|$)/.exec(
      text(content),
    );
  return match ? { id: match[1]!, status: match[2]! } : undefined;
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
    }
  >();
  private readonly results = new Set<string>();
  private readonly generations = new Map<string, number>();
  private begin(id: string, phase: "queued" | "running") {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.helpers.set(id, phase);
  }
  private readonly entries = new Set<string>();
  private readonly aliases = new Map<string, string>();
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
      if (entry.type === "message" && entry.message.role === "toolResult")
        this.applyToolResult(
          entry.message.toolCallId,
          entry.message.toolName,
          entry.message.details,
          entry.message.content,
          entry.message.isError,
        );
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
    if (kind === "started") this.begin(id, "running");
    else if (kind === "created") {
      // Fast completion can precede created; retain its undelivered result.
      if (!this.helpers.has(id) || this.helpers.get(id) === "consumed")
        this.begin(id, "queued");
    } else this.helpers.set(id, "awaiting_result");
  }

  toolCall(id: string, name: string, input: unknown) {
    this.synchronize();
    if (!helperTools.has(name)) return;
    const call: {
      name: string;
      input: Details;
      resume?: { id: string; generation: number };
    } = { name, input: object(input) };
    const resume = object(input).resume;
    if (name === "Agent" && typeof resume === "string") {
      const agentId = this.aliases.get(resume.replace(/^@/, "")) ?? resume;
      call.resume = {
        id: agentId,
        generation: this.generations.get(agentId) ?? 0,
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
    content: unknown,
    isError: boolean,
  ) {
    this.synchronize();
    this.applyToolResult(id, name, details, content, isError);
  }

  private applyToolResult(
    id: string,
    name: string,
    details: unknown,
    content: unknown,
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
      if (typeof call?.input.name === "string")
        this.aliases.set(call.input.name, agentId);
      if (terminal.has(String(value.status)))
        this.helpers.set(agentId, "consumed");
      else {
        const phase = /^Agent queued in background\./.test(text(content))
          ? "queued"
          : "running";
        if (
          call?.resume?.id === agentId &&
          call.resume.generation === (this.generations.get(agentId) ?? 0)
        )
          this.begin(agentId, phase);
        else if (
          !["awaiting_result", "consumed"].includes(
            this.helpers.get(agentId) ?? "",
          )
        )
          this.helpers.set(agentId, phase);
      }
    }
    if (name === "get_subagent_result") {
      const consumed = consumedAgentResult(content);
      if (consumed) {
        if (typeof call?.input.agent_id === "string")
          this.aliases.set(call.input.agent_id.replace(/^@/, ""), consumed.id);
        this.helpers.set(
          consumed.id,
          terminal.has(consumed.status)
            ? "consumed"
            : consumed.status === "queued"
              ? "queued"
              : "running",
        );
      }
    }
  }

  externalQueued(reference: unknown) {
    this.synchronize();
    if (typeof reference === "string" && !this.helpers.has(reference))
      this.begin(reference, "queued");
  }

  rpcReply(method: "stop" | "consume", reference: unknown): () => void {
    const id =
      typeof reference === "string"
        ? (this.aliases.get(reference.replace(/^@/, "")) ?? reference)
        : undefined;
    const generation = id === undefined ? undefined : this.generations.get(id);
    return () => {
      if (id !== undefined && generation === this.generations.get(id))
        this.rpcAccepted(method, id);
    };
  }

  // Upstream UI can stop a queued background helper without any event.
  // No public read-only status RPC exists. Keep such IDs pending until explicit
  // get_subagent_result or a successful public stop/consume reply confirms them;
  // never call the consuming tool automatically or guess based on elapsed time.
  rpcAccepted(method: "stop" | "consume", reference: unknown) {
    this.synchronize();
    if (typeof reference !== "string") return;
    const id = this.aliases.get(reference.replace(/^@/, "")) ?? reference;
    const phase = this.helpers.get(id);
    if (
      (method === "consume" &&
        (phase === "awaiting_result" || phase === "queued")) ||
      (method === "stop" && phase === "queued")
    )
      this.helpers.set(id, "consumed");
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
    // Observe successful public RPC replies without consuming or re-sending.
    const pending = new Set<() => void>();
    for (const method of ["spawn", "stop", "consume"] as const)
      off.push(
        pi.events.on("subagents:rpc:" + method, (data) => {
          const request = object(data);
          if (typeof request.requestId !== "string") return;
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
    pi.on("tool_result", (event) =>
      activity.toolResult(
        event.toolCallId,
        event.toolName,
        event.details,
        event.content,
        event.isError,
      ),
    );
    pi.on("session_shutdown", () => {
      for (const dispose of off) dispose();
    });
  };
}

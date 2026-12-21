import { SUBAGENT_RUN_TOOLS } from "../roles/tools.js";
import type {
  ExtensionAPI,
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { id as requestId } from "../util.js";
import { usageScopeType } from "../pi/usage.js";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const string = (value: unknown): string | undefined =>
  typeof value === "string" && value.length ? value : undefined;
const records = (value: unknown): RecordValue[] =>
  Array.isArray(value) ? value.map(object) : [];
const terminalChildStates = new Set([
  "completed",
  "complete",
  "failed",
  "stopped",
  "paused",
  "rejected",
  "partial",
]);
function workflowCompletions(value: RecordValue): string[] {
  return records(object(value.workflowChildren).children).flatMap((child) => {
    const id = string(child.runId);
    return id && terminalChildStates.has(String(child.state)) ? [id] : [];
  });
}
const receiptType = "evoresearch-helper-receipt";
const tokenField = "evoresearch_delivery_token";
type Run = {
  generation: number;
  phase: "running" | "awaiting_notification" | "consumed";
  background: boolean;
  processExpected: boolean;
  startedAt?: number;
  notificationTokens?: string[];
  processStopped?: boolean;
  pendingChildren?: number[];
  completedChildren?: Map<number, string>;
};

/** Tracks execution AND native delivery, scoped to one owning Pi session.
 *
 * wrapPi adds an opaque receipt token to each native batched notice without changing its content or
 * delivery mode. A watcher completion carrying notificationDeliveredAt proves
 * Pi accepted its notice. We wait for ALL notices accepted before that receipt
 * to enter the transcript. This conservative barrier works even when several
 * batch flushes interleave; no run is matched by parsing natural-language text.
 */
export class AssistantActivity {
  waitToolName: string | null = null;
  private readonly runs = new Map<string, Run>();
  private readonly calls = new Map<string, RecordValue>();
  private readonly results = new Set<string>();
  private readonly entries = new Set<string>();
  private readonly pendingNotifications = new Set<string>();
  private readonly recordedNotifications = new Set<string>();
  private readonly queuedNotifications = new Map<
    string,
    {
      message: Parameters<ExtensionAPI["sendMessage"]>[0];
      options: Parameters<ExtensionAPI["sendMessage"]>[1];
    }
  >();
  private sessionManager?: SessionManager;
  private pi?: ExtensionAPI;
  private foregroundNotice?: RecordValue;
  private replaying = false;
  private shuttingDown = false;
  private lastSession?: string;
  private lastLeaf?: string | null;

  constructor(readonly manager: () => SessionManager | undefined) {}

  private currentManager() {
    return this.sessionManager ?? this.manager();
  }

  /** Replay only accepted deliveries whose original message never reached the
   * durable transcript. A merely queued notice has no completion receipt yet;
   * the upstream result watcher still owns retrying that result. */
  attach(manager: SessionManager) {
    this.sessionManager = manager;
    this.synchronize();
    const required = new Set<string>();
    for (const run of this.runs.values()) {
      if (run.phase === "consumed") continue;
      for (const token of run.notificationTokens ?? []) required.add(token);
      for (const token of run.completedChildren?.values() ?? [])
        required.add(token);
    }
    for (const token of required) {
      if (this.recordedNotifications.has(token)) continue;
      const pending = this.queuedNotifications.get(token);
      if (!pending)
        throw new Error(
          "A pending native Subagent notification is missing its durable message: " +
            token,
        );
      if (!this.pi)
        throw new Error(
          "Cannot recover native Subagent notifications before attaching the extension API.",
        );
      this.pendingNotifications.add(token);
      // session_start precedes the role's normal resume prompt. Record the
      // recovered native message without starting an extra model loop.
      this.pi.sendMessage(pending.message, {
        ...pending.options,
        triggerTurn: false,
        deliverAs: undefined,
      });
    }
  }

  wrapPi(pi: ExtensionAPI): ExtensionAPI {
    this.pi = pi;
    // Register before upstream's startup hooks: restoring our accepted messages
    // first lets its pending-notice scan observe delivery and skip replaying them.
    pi.on("session_start", (_event, ctx) =>
      this.attach(ctx.sessionManager as SessionManager),
    );
    const events = new Proxy(pi.events, {
      get: (target, key, receiver) => {
        if (key !== "on") return Reflect.get(target, key, receiver);
        return (name: string, listener: (data: unknown) => void) =>
          target.on(name, (data) => {
            if (name !== "subagent:foreground-complete") return listener(data);
            const previous = this.foregroundNotice;
            this.foregroundNotice = object(data);
            try {
              return listener(data);
            } finally {
              this.foregroundNotice = previous;
            }
          });
      },
    });
    return new Proxy(pi, {
      get: (target, key, receiver) => {
        if (key === "events") return events;
        if (key !== "sendMessage") return Reflect.get(target, key, receiver);
        return ((message, options) => {
          if (message.customType !== "subagent-notify")
            return target.sendMessage(message, options);
          const token = requestId();
          this.pendingNotifications.add(token);
          const trackedMessage = {
            ...message,
            details: { ...object(message.details), [tokenField]: token },
          };
          const queued = {
            kind: "notice_queued",
            token,
            message: trackedMessage,
            options,
          };
          this.receipt(queued);
          this.persist(queued);
          try {
            const returned = target.sendMessage(
              trackedMessage,
              this.shuttingDown ? { ...options, triggerTurn: false } : options,
            );
            const foreground = this.foregroundNotice;
            const runId = string(foreground?.runId);
            if (
              foreground &&
              runId &&
              this.owned(foreground) &&
              typeof foreground.taskIndex === "number"
            ) {
              if (!this.runs.has(runId)) this.begin(runId, false);
              const receipt = {
                kind: "foreground_notification",
                id: runId,
                generation: this.runs.get(runId)!.generation,
                index: foreground.taskIndex,
                token,
              };
              this.receipt(receipt);
              this.persist(receipt);
            }
            return returned;
          } catch (error) {
            this.pendingNotifications.delete(token);
            const cancelled = { kind: "notice_cancelled", token };
            this.receipt(cancelled);
            this.persist(cancelled);
            throw error;
          }
        }) as ExtensionAPI["sendMessage"];
      },
    });
  }

  private owned(data: RecordValue): boolean {
    const manager = this.currentManager();
    if (!manager) return false;
    return (
      data.sessionId === manager.getSessionId() ||
      data.sessionId === manager.getSessionFile()
    );
  }

  private persist(data: RecordValue) {
    if (!this.replaying)
      this.currentManager()?.appendCustomEntry(receiptType, data);
  }

  private synchronize() {
    if (this.replaying) return;
    const manager = this.currentManager();
    if (!manager) return;
    const session = manager.getSessionId(),
      leaf = manager.getLeafId();
    if (session === this.lastSession && leaf === this.lastLeaf) return;
    this.lastSession = session;
    this.lastLeaf = leaf;
    const branch = manager.getBranch();
    let boundary = -1;
    for (const [i, entry] of branch.entries())
      if (
        entry.type === "custom" &&
        entry.customType === usageScopeType &&
        object(entry.data).session_id === session
      )
        boundary = i;
    this.replaying = true;
    try {
      for (const entry of branch.slice(boundary + 1)) {
        if (this.entries.has(entry.id)) continue;
        this.entries.add(entry.id);
        // Pi persists partial tool calls in interrupted/failed/deferred replies,
        // but never executes them. Only replay requests Pi could have dispatched;
        // lifecycle receipts below still retain helpers that actually started.
        if (
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.stopReason !== "aborted" &&
          entry.message.stopReason !== "error" &&
          entry.message.stopReason !== "deferred"
        )
          for (const part of entry.message.content)
            if (part.type === "toolCall")
              this.toolCall(part.id, part.name, part.arguments);
        if (entry.type === "message" && entry.message.role === "toolResult")
          this.toolResult(
            entry.message.toolCallId,
            entry.message.toolName,
            entry.message.details,
            entry.message.content,
            entry.message.isError,
          );
        if (entry.type === "custom" && entry.customType === receiptType)
          this.receipt(object(entry.data));
        if (entry.type === "custom_message") {
          const details = object(entry.details);
          const token = string(details[tokenField]);
          if (entry.customType === "subagent-notify" && token) {
            this.recordedNotifications.add(token);
            this.pendingNotifications.delete(token);
            this.queuedNotifications.delete(token);
          }
          if (entry.customType === "subagent-wait-subscription")
            this.consumeCompletions(details);
        }
      }
      this.settleNotifications();
    } finally {
      this.replaying = false;
    }
  }

  private settleNotifications() {
    for (const run of this.runs.values()) {
      if (
        run.phase === "awaiting_notification" &&
        run.notificationTokens &&
        run.notificationTokens.every((token) =>
          this.recordedNotifications.has(token),
        )
      )
        run.phase = "consumed";
      if (
        run.pendingChildren &&
        run.pendingChildren.every((index) => {
          const token = run.completedChildren?.get(index);
          return token !== undefined && this.recordedNotifications.has(token);
        })
      )
        run.phase = "consumed";
    }
  }

  private receipt(data: RecordValue) {
    const token = string(data.token);
    if (data.kind === "notice_queued" && token) {
      const message = object(data.message);
      if (
        message.customType === "subagent-notify" &&
        object(message.details)[tokenField] === token
      )
        this.queuedNotifications.set(token, {
          message: message as unknown as Parameters<
            ExtensionAPI["sendMessage"]
          >[0],
          options: object(data.options) as Parameters<
            ExtensionAPI["sendMessage"]
          >[1],
        });
      return;
    }
    if (data.kind === "notice_cancelled" && token) {
      this.queuedNotifications.delete(token);
      return;
    }
    const id = string(data.id);
    if (!id || typeof data.generation !== "number") return;
    if (data.kind === "started") {
      const previous = this.runs.get(id);
      if (previous && previous.generation >= data.generation) return;
      this.runs.set(id, {
        generation: data.generation,
        phase: "running",
        background: data.background === true,
        processExpected: data.processExpected === true,
        ...(typeof data.startedAt === "number"
          ? { startedAt: data.startedAt }
          : {}),
      });
      return;
    }
    const run = this.runs.get(id);
    if (!run || run.generation !== data.generation) return;
    if (data.kind === "notification") {
      run.phase = "awaiting_notification";
      run.notificationTokens = Array.isArray(data.tokens)
        ? data.tokens.filter(
            (token): token is string => typeof token === "string",
          )
        : undefined;
      this.settleNotifications();
    }
    if (data.kind === "consumed") run.phase = "consumed";
    if (data.kind === "process_stopped") run.processStopped = true;
    if (
      data.kind === "foreground_notification" &&
      typeof data.index === "number" &&
      typeof data.token === "string"
    ) {
      (run.completedChildren ??= new Map()).set(data.index, data.token);
      this.settleNotifications();
    }
    if (data.kind === "foreground_pending" && Array.isArray(data.indices)) {
      run.pendingChildren = data.indices.filter(
        (index): index is number => typeof index === "number",
      );
      this.settleNotifications();
    }
  }

  private begin(
    id: string,
    background: boolean,
    startedAt?: number,
    processExpected = background,
  ) {
    const run = this.runs.get(id);
    const receipt = {
      kind: "started",
      id,
      generation: (run?.generation ?? 0) + 1,
      background,
      processExpected,
      ...(startedAt === undefined ? {} : { startedAt }),
    };
    this.receipt(receipt);
    this.persist(receipt);
  }

  lifecycle(
    kind: "started" | "complete" | "foreground_complete" | "process_terminal",
    raw: unknown,
  ) {
    this.synchronize();
    const data = object(raw),
      id = string(data.runId) ?? string(data.id);
    if (
      !id ||
      (kind === "process_terminal" ? !this.runs.has(id) : !this.owned(data))
    )
      return;
    if (kind === "started") {
      this.begin(
        id,
        true,
        typeof data.timestamp === "number" ? data.timestamp : Date.now(),
        data.mode !== "workflow",
      );
      return;
    }
    if (!this.runs.has(id))
      this.begin(
        id,
        kind !== "foreground_complete",
        undefined,
        kind !== "foreground_complete" && data.mode !== "workflow",
      );
    const run = this.runs.get(id)!;
    if (
      typeof data.timestamp === "number" &&
      run.startedAt !== undefined &&
      data.timestamp < run.startedAt
    )
      return;
    if (kind === "process_terminal") {
      if (data.state === "observed" || data.state === "not-started") {
        const receipt = {
          kind: "process_stopped",
          id,
          generation: run.generation,
        };
        this.receipt(receipt);
        this.persist(receipt);
      }
      return;
    }
    // Earlier workflow reconciliation events are NOT delivery receipts.
    if (
      kind === "complete" &&
      !(
        typeof data.notificationDeliveredAt === "number" &&
        Number.isFinite(data.notificationDeliveredAt)
      )
    )
      return;
    // Foreground detach notifications are emitted before delivery acceptance.
    // Their native wait tool result confirms consumption instead.
    if (kind === "foreground_complete") return;
    if (!this.pi)
      throw new Error(
        "Subagent notification tracking requires the wrapped extension API.",
      );
    const receipt = {
      kind: "notification",
      id,
      generation: run.generation,
      tokens: [...this.pendingNotifications],
    };
    this.receipt(receipt);
    this.persist(receipt);
    // Workflow-owned async children publish into the workflow's private result
    // file; they intentionally have no separate parent notification. The final
    // structured child inventory proves exactly which results this notice owns.
    for (const childId of workflowCompletions(data)) {
      const child = this.runs.get(childId);
      if (!child) continue;
      const childReceipt = {
        ...receipt,
        id: childId,
        generation: child.generation,
      };
      this.receipt(childReceipt);
      this.persist(childReceipt);
    }
  }

  private tracksTool(name: string): boolean {
    return SUBAGENT_RUN_TOOLS.has(name) || name === this.waitToolName;
  }

  toolCall(id: string, name: string, input: unknown) {
    this.synchronize();
    if (this.tracksTool(name) && !this.results.has(id))
      this.calls.set(id, object(input));
  }

  private consume(id: string) {
    const run = this.runs.get(id);
    if (!run) return;
    const receipt = { kind: "consumed", id, generation: run.generation };
    this.receipt(receipt);
    this.persist(receipt);
  }

  private consumeCompletions(details: RecordValue) {
    for (const completion of records(details.completions)) {
      const id = string(completion.runId);
      if (id) this.consume(id);
      for (const childId of workflowCompletions(completion))
        this.consume(childId);
    }
  }

  toolResult(
    id: string,
    name: string,
    details: unknown,
    _content: unknown,
    isError: boolean,
  ) {
    this.synchronize();
    if (!this.tracksTool(name) || this.results.has(id)) return;
    this.results.add(id);
    const input = this.calls.get(id);
    this.calls.delete(id);
    const value = object(details);
    // A wait tool error can still deliver terminal results for failed helpers.
    this.consumeCompletions(value);
    if (!SUBAGENT_RUN_TOOLS.has(name) || isError) return;
    const asyncId = string(value.asyncId);
    const runId = asyncId ?? string(value.runId);
    if (!runId || value.mode === "management") return;
    if (asyncId) {
      const previous = this.runs.get(runId);
      if (
        !previous ||
        (previous.phase === "consumed" &&
          (name === "subagent_resume" || input?.action === "resume"))
      )
        this.begin(runId, true, undefined, value.mode !== "workflow");
      return;
    }
    const running = records(value.results).filter(
      (result) =>
        result.detached === true ||
        object(result.progress).status === "running",
    );
    if (!this.runs.has(runId)) this.begin(runId, false);
    if (!running.length) this.consume(runId);
    else {
      const receipt = {
        kind: "foreground_pending",
        id: runId,
        generation: this.runs.get(runId)!.generation,
        indices: running.map((result) => result.index),
      };
      this.receipt(receipt);
      this.persist(receipt);
    }
    for (const childId of workflowCompletions(value)) this.consume(childId);
  }

  count(): number {
    this.synchronize();
    return (
      this.calls.size +
      [...this.runs.values()].filter((run) => run.phase !== "consumed").length
    );
  }

  ready(nativeIdle: boolean): boolean {
    return nativeIdle && this.count() === 0;
  }

  private rpc(
    method: string,
    params: RecordValue,
    timeoutMs: number,
  ): Promise<RecordValue> {
    const pi = this.pi;
    if (!pi)
      return Promise.reject(
        new Error("Subagent lifecycle API was not attached."),
      );
    const rid = requestId();
    return new Promise((resolve, reject) => {
      const dispose = pi.events.on("subagents:rpc:v1:reply:" + rid, (raw) => {
        clearTimeout(timer);
        dispose();
        const reply = object(raw);
        if (reply.success === true) resolve(object(reply.data));
        else
          reject(
            new Error(
              string(object(reply.error).message) ?? "Subagent RPC failed",
            ),
          );
      });
      const timer = setTimeout(() => {
        dispose();
        reject(new Error("Subagent " + method + " RPC timed out."));
      }, timeoutMs);
      pi.events.emit("subagents:rpc:v1:request", {
        version: 1,
        requestId: rid,
        method,
        params,
      });
    });
  }

  /** Stop the role's helpers BEFORE unloading their owner extension/RPC. */
  async shutdown(timeoutMs = 15000): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.synchronize();
    const live = [...this.runs].filter(([, run]) =>
      run.background ? !run.processStopped : run.phase !== "consumed",
    );
    if (!live.length) return;
    // Wall-clock adjustments must not shorten or extend a shutdown timeout.
    const deadline = performance.now() + timeoutMs;
    const outcomes = await Promise.allSettled(
      live.map(async ([id, original]) => {
        try {
          await this.rpc(
            original.background ? "stop" : "interrupt",
            { id },
            Math.min(timeoutMs, 5000),
          );
        } catch (error) {
          if (
            this.runs.get(id)?.processStopped !== true &&
            this.runs.get(id)?.phase === "running"
          )
            throw error;
        }
        while (performance.now() < deadline) {
          this.synchronize();
          const run = this.runs.get(id);
          if (
            !run ||
            run.processStopped ||
            (!run.processExpected && run.phase !== "running")
          )
            return;
          const status = await this.rpc(
            "status",
            { id },
            Math.min(5000, Math.max(1, deadline - performance.now())),
          );
          const proof = object(
            object(object(status.details).lifecycleStatus).processTerminal,
          );
          if (proof.state === "observed" || proof.state === "not-started") {
            this.lifecycle("process_terminal", { ...proof, runId: id });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(
          "Subagent " +
            id +
            " did not acknowledge termination before role shutdown.",
        );
      }),
    );
    const errors = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [String(outcome.reason)] : [],
    );
    if (errors.length) throw new Error(errors.join("; "));
  }
}

export function activityExtension(
  activity: AssistantActivity,
): ExtensionFactory {
  return (pi) => {
    const off = [
      pi.events.on("subagent:async-started", (data) =>
        activity.lifecycle("started", data),
      ),
      pi.events.on("subagent:async-complete", (data) =>
        activity.lifecycle("complete", data),
      ),
      pi.events.on("subagent:foreground-complete", (data) =>
        activity.lifecycle("foreground_complete", data),
      ),
      pi.events.on("subagent:process-terminal", (data) =>
        activity.lifecycle("process_terminal", data),
      ),
    ];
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

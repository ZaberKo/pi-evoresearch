import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { prepare, standaloneSession } from "./child.js";
import { Mailbox, notification } from "./mailbox.js";
import * as records from "./records.js";
import type {
  AgentManager,
  ChildInput,
  Delivery,
  Info,
  Sender,
  Spawn,
  Status,
  StopSource,
} from "./runtime-types.js";

interface Run {
  log: SessionManager;
  session?: AgentSession;
  cancel?: StopSource | "interrupted";
  done?: Promise<void>;
  finishing?: boolean;
}

function notDirect(id: string) {
  return new Error(
    `Not a direct subagent: ${id}. Call subagent_status without an ID to list your direct subagents.`,
  );
}

export function taskPrompt(info: Info, task: string, context?: string) {
  const fork = info.agent_type === "fork";
  return [
    "<subagent_context>",
    "ID: " + info.id,
    "Parent ID: " + info.parent_id,
    "You are a subagent. Your final response is automatically sent to your parent.",
    ...(fork
      ? [
          "The preceding conversation belongs to your parent. Use it as context for the task below.",
        ]
      : context
        ? [context]
        : []),
    "</subagent_context>",
    "<task>",
    task,
    "</task>",
  ].join("\n");
}

function backgroundBusy(sender?: Sender) {
  let busy = false;
  sender?.pi.events.emit("background_bash.query", {
    sessionId: sender.ctx.sessionManager.getSessionId(),
    respond: ({ hasWork }: { hasWork: boolean }) => {
      busy ||= hasWork;
    },
  });
  return busy;
}

/** Owns a single delegation tree. Each active node has its own Pi SDK session.
 * Root binding may come and go as the user switches foreground sessions. */
export class Manager implements AgentManager {
  readonly rootId: string;
  private readonly agents = new Map<string, Info>();
  private readonly runs = new Map<string, Run>();
  private readonly bindings = new Map<string, Sender>();
  private readonly memory = new Map<string, SessionManager>();
  private readonly mailbox: Mailbox;
  private closing = false;
  private lastCreated = 0;

  constructor(sender: Sender) {
    const saved = records.restore(sender.ctx);
    this.rootId = saved.rootId;
    // Restoration walks the tree depth-first. Older records without a rank
    // predate every ranked child, even if we encounter them later in the tree.
    let legacyOrder = 0;
    for (const agent of saved.agents) {
      agent.creation_order ??= ++legacyOrder;
      this.lastCreated = Math.max(this.lastCreated, agent.creation_order);
      this.agents.set(agent.id, agent);
    }
    // A stopped recipient can never resume to acknowledge old deliveries.
    this.mailbox = new Mailbox(
      saved.pending.filter((d) => !this.isStopped(d.to)),
    );
    this.attach(sender);
  }

  attach(sender: Sender, id = this.rootId) {
    this.bindings.set(id, sender);
    if (id === this.rootId) {
      sender.options.controller?.({
        count: () => this.count(),
        shutdown: () => this.close(),
      });
      this.changed();
    }
  }

  detach(id = this.rootId) {
    this.receipts(id);
    this.bindings.delete(id);
    this.mailbox.release(id);
  }

  count() {
    // Only outstanding work can block parent completion. An interrupted
    // recipient's backlog resumes when the parent explicitly wakes it.
    return (
      this.runs.size +
      this.mailbox.pending.filter((d) => d.to === this.rootId).length
    );
  }

  private changed() {
    const sender = this.bindings.get(this.rootId);
    sender?.changed?.();
    this.mailbox.signal();
  }

  private requireAgent(id: string) {
    const agent = this.agents.get(id);
    if (!agent) throw new Error("Unknown subagent ID: " + id);
    return agent;
  }

  private isStopped(id: string) {
    return (
      this.agents.get(id)?.status === "stopped" || !!this.runs.get(id)?.cancel
    );
  }

  private sender(id: string) {
    const sender = this.bindings.get(id);
    if (this.closing || !sender || this.runs.get(id)?.cancel)
      throw new Error("The agent session is no longer active.");
    return sender;
  }

  private log(id: string) {
    return (
      this.runs.get(id)?.log ??
      this.memory.get(id) ??
      records.open(this.requireAgent(id))
    );
  }

  all() {
    return [...this.agents.values()].map((a) => ({ ...a }));
  }

  liveLeaf(id: string) {
    return this.runs.get(id)?.log.getLeafId();
  }

  entries(id: string) {
    return this.log(id).getBranch();
  }

  status(parentId: string, id?: string) {
    const agents = [...this.agents.values()]
      .filter((a) => a.parent_id === parentId && (!id || a.id === id))
      .map((a) => ({ ...a }));
    if (id && !agents.length) throw notDirect(id);
    return agents;
  }

  private available(parent: Sender) {
    if (this.runs.size >= parent.settings.maxSubagents)
      throw new Error(
        `Subagent limit reached (maxSubagents: ${parent.settings.maxSubagents}). Wait for a subagent to finish.`,
      );
  }

  spawn(parentId: string, params: Spawn) {
    const parent = this.sender(parentId);
    if (!params.task.trim() || !params.description.trim())
      throw new Error("Provide a task and a short description.");
    if ((parent.options.child?.depth ?? 0) >= parent.settings.maxDepth)
      throw new Error(
        `Subagent depth limit reached (maxDepth: ${parent.settings.maxDepth}).`,
      );
    this.available(parent);
    const plan = prepare(parent, params);
    const log = records.create(parent, params.agent_type === "fork");
    let id = records.shortId();
    while (this.agents.has(id) || id === this.rootId) id = records.shortId();
    const info: Info = {
      id,
      parent_id: parentId,
      agent_type: params.agent_type ?? "general",
      // Completion messages and session names use this as a one-line title.
      description: params.description.trim().replace(/\s+/g, " "),
      status: "running",
      session_id: log.getSessionId(),
      session_file: log.getSessionFile(),
      cwd: parent.ctx.cwd,
      model: plan.model.provider + "/" + plan.model.id,
      effort: plan.thinkingLevel,
      creation_order: ++this.lastCreated,
      started: Date.now(),
      tokens: 0,
    };
    records.identity(log, info, parent);
    parent.options.onSession?.(log);
    this.agents.set(id, info);
    this.start(
      info,
      log,
      parent,
      plan,
      taskPrompt(info, params.task, parent.options.taskContext),
    );
    return { ...info };
  }

  private start(
    info: Info,
    log: SessionManager,
    parent: Sender,
    plan: ReturnType<typeof prepare>,
    prompt?: string,
  ) {
    const run: Run = { log };
    this.runs.set(info.id, run);
    this.changed();
    run.done = this.execute(info, run, parent, plan, prompt)
      .catch((error) => {
        info.status = "failed";
        info.result = error instanceof Error ? error.message : String(error);
        process.emitWarning("Cannot persist subagent result: " + info.result);
      })
      .finally(() => {
        this.runs.delete(info.id);
        this.changed();
        this.flush();
      });
  }

  private async execute(
    info: Info,
    run: Run,
    parent: Sender,
    plan: ReturnType<typeof prepare>,
    prompt?: string,
  ) {
    const { id } = info;
    // Both new tasks and follow-ups start a new SDK session.
    const depth = (parent.options.child?.depth ?? 0) + 1;
    if (depth >= parent.settings.maxDepth)
      plan.tools = plan.tools.filter((name) => name !== "subagent_spawn");
    const child = parent.extension({
      ...parent.options,
      configRoot: parent.options.configRoot ?? parent.ctx.cwd,
      child: {
        manager: this,
        id,
        depth,
        settings: parent.settings,
        canSpawn: plan.tools.includes("subagent_spawn"),
      },
    });
    const input: ChildInput = {
      ...plan,
      cwd: info.cwd,
      manager: run.log,
      creationOrder: info.creation_order!,
      extensionFactory: async (pi) => {
        // Tools activated later by extensions or tool_search must respect the
        // same parent and Markdown restrictions as the initial loadout.
        pi.on("tool_call", (event) => {
          if (run.cancel)
            return { block: true, reason: "Subagent execution cancelled." };
          if (!input.tools.includes(event.toolName))
            return {
              block: true,
              reason: "Tool unavailable to this subagent: " + event.toolName,
            };
        });
        if (plan.systemPrompt)
          pi.on("before_agent_start", () => ({
            systemPrompt: plan.systemPrompt,
          }));
        await child(pi);
      },
    };
    let status: Status = "idle";
    let result = "";
    try {
      const session = (run.session = await (parent.options.createChild?.(
        input,
      ) ?? standaloneSession(input, parent)));
      session.subscribe((event) => {
        // Pi may still be preparing input when stop() calls session.abort().
        // Cancel a late start as soon as the native agent owns an abort signal.
        if (event.type === "agent_start" && run.cancel) session.agent.abort();
        if (event.type === "message_end") {
          if (event.message.role === "assistant") {
            info.tokens += event.message.usage.totalTokens;
            this.bindings.get(this.rootId)?.changed?.();
          }
          this.receipts(id);
        }
      });
      if (!run.cancel) await session.bindExtensions({ mode: "print" });
      if (!run.cancel && prompt)
        await session.prompt(prompt, { expandPromptTemplates: false });
      while (!run.cancel) {
        await session.waitForIdle();
        if (run.cancel) break;
        this.receipts(id);
        const message = this.mailbox.take(id);
        if (message) {
          // Do not steer. A follow-up starts after the entire current run.
          await session.sendCustomMessage(notification(message), {
            triggerTurn: true,
            deliverAs: "followUp",
          });
          continue;
        }
        const last = session.messages.findLast((m) => m.role === "assistant");
        if (last?.stopReason === "error" || last?.stopReason === "aborted")
          throw new Error(
            last.errorMessage || "Subagent execution " + last.stopReason,
          );
        if (
          ![...this.runs.keys()].some(
            (childId) => this.agents.get(childId)?.parent_id === id,
          ) &&
          !backgroundBusy(this.bindings.get(id))
        ) {
          result = session.getLastAssistantText() ?? "";
          if (!result.trim()) result = "No final response was returned.";
          break;
        }
        await delay(50);
      }
    } catch (error) {
      status = "failed";
      result = error instanceof Error ? error.message : String(error);
    } finally {
      run.finishing = true;
      const session = run.session;
      if (session) {
        try {
          await session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
        } finally {
          session.dispose();
          // Only standalone sessions own their runtime. Hosts may share one across the tree.
          if (!parent.options.createChild)
            await session.modelRuntime.dispose?.();
        }
      }
      this.detach(id);
    }
    if (run.cancel) {
      status = run.cancel === "interrupted" ? "interrupted" : "stopped";
      result =
        status === "stopped"
          ? "Stopped by request."
          : "Session closed before completion.";
    }
    // Pi normally writes the first user turn on prompt. Even startup failures
    // must retain the original task for inspection and subsequent messages.
    if (
      prompt &&
      (status === "failed" || run.cancel) &&
      !records.hasTask(run.log)
    )
      run.log.appendMessage({
        role: "user",
        content: prompt,
        timestamp: info.started,
      });
    Object.assign(info, { status, result, ended: Date.now() });
    records.state(run.log, info);
    if (!info.session_file) this.memory.set(id, run.log);
    if (
      (!run.cancel || run.cancel === "user") &&
      !this.closing &&
      !this.isStopped(info.parent_id)
    )
      this.queue({
        id: randomUUID(),
        from: id,
        to: info.parent_id,
        kind: "completion",
        content: [
          "Subagent " +
            id +
            " " +
            (status === "idle" ? "finished" : status) +
            ".",
          info.description,
          result,
        ].join("\n"),
      });
  }

  private owner(d: Delivery) {
    return this.agents.get(d.from)?.parent_id === d.to ? d.from : d.to;
  }

  private queue(d: Delivery) {
    records.enqueue(this.log(this.owner(d)), d);
    this.mailbox.push(d);
    this.changed();
    this.flush();
  }

  private acknowledge(d: Delivery) {
    const owner = this.owner(d);
    // The native receipt remains authoritative if the sender was already
    // detached. No need to reopen every completed transcript just to mark it.
    const log = this.runs.get(owner)?.log ?? this.memory.get(owner);
    if (log) records.delivered(log, d);
    this.mailbox.remove(d);
  }

  private receipts(id: string) {
    const sender = this.bindings.get(id);
    if (!sender || !this.mailbox.pending.length) return;
    const recorded = this.mailbox.recorded(sender, id);
    for (const d of recorded) this.acknowledge(d);
    if (recorded.length) this.changed();
  }

  /** Wake only the attached root, and only at a clean turn boundary. Children
   * drain their own messages serially inside execute(). */
  flush() {
    if (this.closing) return;
    this.receipts(this.rootId);
    const root = this.bindings.get(this.rootId);
    if (!root || !root.ctx.isIdle() || root.ctx.hasPendingMessages()) return;
    const d = this.mailbox.take(this.rootId);
    if (!d) return;
    root.pi.sendMessage(notification(d), {
      triggerTurn: true,
      deliverAs: "followUp",
    });
  }

  wait(from: string, ids?: string[], seconds = 60, signal?: AbortSignal) {
    this.sender(from);
    const children = this.status(from);
    const selection = new Set(ids ?? children.map((a) => a.id));
    for (const id of selection)
      if (!children.some((a) => a.id === id)) throw notDirect(id);
    return this.mailbox.wait(
      from,
      (d) => selection.has(d.from),
      () => !this.closing && [...selection].some((id) => this.runs.has(id)),
      seconds,
      signal,
    );
  }

  async send(
    from: string,
    to: string,
    message: string,
    wait = 0,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const upward = this.agents.get(from)?.parent_id === to;
    if (!upward && this.agents.get(to)?.parent_id !== from) {
      const parentId = this.agents.get(from)?.parent_id;
      throw new Error(
        `Cannot message ${to}. Messages can only be exchanged with ` +
          (parentId ? `your parent (${parentId}) or ` : "") +
          "your direct subagents. Call subagent_status to list your direct subagents.",
      );
    }
    // Finish native session shutdown before resuming. Otherwise the final
    // mailbox check has already run and this follow-up would be stranded.
    const current = this.runs.get(to);
    if (!upward && current?.finishing) await current.done;
    signal?.throwIfAborted();
    const sender = this.sender(from);
    if (!message.trim()) throw new Error("Provide a non-empty message.");
    if (this.isStopped(to))
      throw new Error("Cannot message a stopped subagent.");
    const prior = new Set(this.mailbox.pending.map((d) => d.id));
    if (!upward && !this.runs.has(to)) {
      this.available(sender);
      const info = this.requireAgent(to);
      const plan = prepare(sender, info);
      const log = this.log(to);
      Object.assign(info, {
        status: "running",
        started: Date.now(),
        result: undefined,
        ended: undefined,
      });
      records.state(log, info);
      this.start(info, log, sender, plan);
    }
    this.queue({
      id: randomUUID(),
      from,
      to,
      kind: "message",
      content: "Message from " + from + ":\n" + message,
    });
    if (!wait) return;
    return this.mailbox.wait(
      from,
      (d) => d.from === to && !prior.has(d.id),
      () => !this.closing && (to === this.rootId || this.runs.has(to)),
      wait,
      signal,
    );
  }

  async stop(parent: string, id: string, source: StopSource) {
    const target = this.requireAgent(id);
    if (
      source === "user" ? parent !== this.rootId : target.parent_id !== parent
    )
      throw notDirect(id);
    const ids = new Set([id]);
    for (const a of this.agents.values())
      if (ids.has(a.parent_id)) ids.add(a.id);
    for (const child of ids) {
      const agent = this.requireAgent(child);
      if (!this.runs.has(child) && agent.status !== "stopped") {
        agent.status = "stopped";
        agent.ended = Date.now();
        records.state(this.log(child), agent);
      }
    }
    for (const d of [...this.mailbox.pending])
      if (ids.has(d.to)) this.acknowledge(d);
    await this.cancel(ids, source);
  }

  private async cancel(ids: Set<string>, source: StopSource | "interrupted") {
    const runs = [...this.runs]
      .filter(([id]) => ids.has(id))
      .map(([, run]) => run);
    // A tool call returns its own receipt, even if a UI stop overlaps it.
    // Mark the entire subtree before aborting any one session.
    const active = runs.filter((run) => !run.cancel);
    for (const run of runs) {
      if (!run.cancel || (run.cancel === "user" && source === "tool"))
        run.cancel = source;
    }
    this.changed();
    await Promise.all([
      ...active.map((run) => run.session?.abort()),
      ...runs.map((run) => run.done),
    ]);
  }

  async close() {
    this.closing = true;
    await this.cancel(new Set(this.runs.keys()), "interrupted");
    this.bindings.clear();
  }
}

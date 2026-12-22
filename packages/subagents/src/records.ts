import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  SessionManager,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Delivery, Info, Sender } from "./runtime-types.js";

export function shortId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 6 }, () => chars[randomInt(chars.length)]).join(
    "",
  );
}

function childrenDir(file: string) {
  return file.endsWith(".jsonl") ? file.slice(0, -6) : file + ".children";
}

export function create(parent: Sender, fork: boolean) {
  const { cwd } = parent.ctx;
  const source = parent.ctx.sessionManager;
  const parentSession = source.getSessionFile();
  if (!parentSession) {
    return SessionManager.inMemory(
      cwd,
      undefined,
      fork ? source.getEntries() : undefined,
    );
  }
  const dir = childrenDir(parentSession);
  return fork
    ? SessionManager.forkFrom(parentSession, cwd, dir)
    : SessionManager.create(cwd, dir, { parentSession });
}

export function open(info: Info) {
  const path = info.session_file;
  if (!path || !existsSync(path))
    throw new Error(`Session file unavailable for subagent ${info.id}.`);
  const manager = SessionManager.open(path, dirname(path));
  if (manager.getSessionId() !== info.session_id)
    throw new Error(`Unexpected session file for subagent ${info.id}.`);
  return manager;
}

export function identity(manager: SessionManager, info: Info, parent: Sender) {
  const { id, parent_id, agent_type, description, session_id } = info;
  manager.appendCustomEntry("subagent.identity", {
    id,
    parent_id,
    agent_type,
    description,
    session_id,
  });
  manager.appendSessionInfo(description);
  // Snapshots must not change when the running task mutates its Info.
  parent.pi.appendEntry("subagent.child", {
    owner: parent.ctx.sessionManager.getSessionId(),
    info: { ...info },
  });
}

// A fork already has the parent's user turns. Only inspect our own task.
export function hasTask(manager: SessionManager) {
  const last = manager
    .getBranch()
    .findLast(
      (entry) =>
        (entry.type === "message" && entry.message.role === "user") ||
        (entry.type === "custom" && entry.customType === "subagent.identity"),
    );
  return last?.type === "message";
}

export function state(manager: SessionManager, info: Info) {
  const { session_id, status, started, ended, tokens, result, model, effort } =
    info;
  manager.appendCustomEntry("subagent.state", {
    session_id,
    status,
    started,
    ended,
    tokens,
    result,
    model,
    effort,
  });
}

export function enqueue(manager: SessionManager, delivery: Delivery) {
  manager.appendCustomEntry("subagent.pending", {
    owner: manager.getSessionId(),
    delivery,
  });
}

export function delivered(manager: SessionManager, delivery: Delivery) {
  manager.appendCustomEntry("subagent.delivered", {
    owner: manager.getSessionId(),
    id: delivery.id,
  });
}

export function deliveryReceipt(entry: SessionEntry) {
  const details =
    entry.type === "custom_message"
      ? entry.details
      : entry.type === "message" && entry.message.role === "toolResult"
        ? entry.message.details
        : undefined;
  return (details as { delivery_id?: string } | undefined)?.delivery_id;
}

type History = ExtensionContext["sessionManager"];

/** A native fork may contain an identity belonging to a different session. */
export function isSubagentSession(
  session: Pick<History, "getSessionId" | "getBranch">,
) {
  const owner = session.getSessionId();
  return session
    .getBranch()
    .some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "subagent.identity" &&
        (entry.data as { session_id?: string } | undefined)?.session_id ===
          owner,
    );
}

// Only follow links written by this branch's owner. Native forks include the
// source's custom entries, but never own its tasks or outstanding deliveries.
export function restore(ctx: Pick<ExtensionContext, "sessionManager">) {
  const agents: Info[] = [];
  const seen = new Set<string>();
  const pending = new Map<string, Delivery>();
  const receipts = new Set<string>();
  let rootId: string | undefined;
  function visit(session: History, self?: Info) {
    const owner = session.getSessionId();
    const file = session.getSessionFile();
    const children: Info[] = [];
    for (const entry of session.getBranch()) {
      const receipt = deliveryReceipt(entry);
      if (receipt) receipts.add(receipt);
      if (entry.type !== "custom") continue;
      if (entry.customType === "subagent.state" && self) {
        const update = entry.data as Partial<Info>;
        if (update?.session_id === owner) {
          const { status, started, ended, tokens, result, model, effort } =
            update;
          Object.assign(self, {
            status,
            started,
            ended,
            tokens,
            result,
            model,
            effort,
          });
        }
      }
      const data = entry.data as {
        owner?: string;
        info?: Info;
        delivery?: Delivery;
        id?: string;
      };
      if (data?.owner !== owner) continue;
      if (entry.customType === "subagent.pending" && data.delivery)
        pending.set(data.delivery.id, data.delivery);
      if (entry.customType === "subagent.delivered" && data.id)
        receipts.add(data.id);
      if (entry.customType !== "subagent.child" || !file || !data.info)
        continue;
      const child = data.info;
      if (
        !child.session_file ||
        dirname(child.session_file) !== childrenDir(file) ||
        seen.has(child.id)
      )
        continue;
      if (!self) rootId ??= child.parent_id;
      if (child.parent_id !== (self?.id ?? rootId) || child.id === rootId)
        continue;
      seen.add(child.id);
      children.push({ ...child });
    }
    for (const child of children) {
      agents.push(child);
      try {
        visit(open(child), child);
        if (child.status === "running") child.status = "interrupted";
      } catch (error) {
        child.status = "failed";
        child.result = error instanceof Error ? error.message : String(error);
      }
    }
  }
  visit(ctx.sessionManager);
  return {
    rootId: rootId ?? shortId(),
    agents,
    pending: [...pending.values()].filter((d) => !receipts.has(d.id)),
  };
}

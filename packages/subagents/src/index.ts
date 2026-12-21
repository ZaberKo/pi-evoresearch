import type {
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  loadDefinitions,
  readSettings,
  type AgentDefinition,
} from "./definitions.js";
import { Manager } from "./manager.js";
import { registerTools } from "./tools.js";
import { showAgents } from "./ui.js";
import type { Sender, SubagentOptions } from "./runtime-types.js";

export { isSubagentSession } from "./records.js";
export { parseAgentMarkdown, type AgentDefinition } from "./definitions.js";
export type {
  SubagentOptions,
  ChildInput,
  Delivery,
  Info,
} from "./runtime-types.js";

// Pi replaces extensions on /resume. Only the independent SDK children survive
// a switch. Never retain a retired parent API to post a notification.
const key = Symbol.for("@zaberko/pi-subagents.detached");
const shared = globalThis as typeof globalThis & {
  [key]?: Map<string, Manager>;
};
const detached = (shared[key] ??= new Map<string, Manager>());

export function createSubagentExtension(
  options: SubagentOptions = {},
): ExtensionFactory {
  return (pi) => {
    let manager: Manager | undefined;
    let definitions: AgentDefinition[] = [];
    let sessionKey: string | undefined;
    const child = options.child;
    function current() {
      if (!manager)
        throw new Error("Subagents are unavailable in this session.");
      return { manager, self: child?.id ?? manager.rootId };
    }

    registerTools(pi, current, () => definitions);
    for (const [kind, title] of [
      ["completion", "Subagent result"],
      ["message", "Agent message"],
    ] as const) {
      pi.registerMessageRenderer(
        "subagent." + kind,
        (message, _options, theme) =>
          new Text(
            theme.fg("accent", title) + "\n" + String(message.content),
            0,
            0,
          ),
      );
    }
    if (!child)
      pi.registerCommand("subagents", {
        description: "Inspect delegated tasks and stop subagents",
        handler: async (_args, ctx) => showAgents(ctx, current().manager),
      });

    function attach(ctx: ExtensionContext) {
      const warn = (message: string) =>
        ctx.hasUI
          ? ctx.ui.notify(message, "warning")
          : process.emitWarning(message);
      definitions = loadDefinitions(ctx, options, warn);
      const sender: Sender = {
        pi,
        ctx,
        definitions,
        options,
        extension: createSubagentExtension,
        settings: readSettings(pi.getSettings()),
        changed: () => {
          if (!ctx.hasUI || child) return;
          const active = manager
            ?.all()
            .filter((a) => a.status === "running").length;
          ctx.ui.setStatus(
            "subagents",
            active
              ? `${active} subagent${active === 1 ? "" : "s"} running`
              : undefined,
          );
        },
      };
      if (child) {
        manager = child.manager;
        manager.attach(sender, child.id);
      } else {
        const file = ctx.sessionManager.getSessionFile();
        sessionKey =
          file && !options.createChild
            ? JSON.stringify([file, ctx.sessionManager.getSessionId()])
            : undefined;
        const previous = sessionKey ? detached.get(sessionKey) : undefined;
        if (previous) {
          detached.delete(sessionKey!);
          manager = previous;
          manager.attach(sender);
        } else manager = new Manager(sender);
        sender.changed?.();
        // Research roles must register with the Supervisor before their first prompt.
        // Their recovery turn flushes pending deliveries at agent_settled.
        if (!options.controller) setImmediate(() => manager?.flush());
      }
    }
    pi.on("session_start", (_event, ctx) => attach(ctx));
    pi.on("session_tree", async (_event, ctx) => {
      if (child) return;
      await manager?.close();
      attach(ctx);
    });
    // Manual compaction clears the busy flag after its event and doesn't
    // produce agent_settled. Drain messages that arrived during compaction.
    const afterCompact = () => {
      setImmediate(() => manager?.flush());
    };
    pi.on("session_compact", afterCompact);
    pi.on("session_compact_failed", afterCompact);
    pi.on("agent_settled", () => manager?.flush());
    pi.on("message_end", () => manager?.flush());
    pi.on("tool_result", () => manager?.flush());
    pi.on("session_shutdown", async ({ reason }) => {
      const previous = manager;
      manager = undefined;
      if (child) return; // Manager owns child shutdown and receipts.
      if (
        previous &&
        sessionKey &&
        ["resume", "new", "fork"].includes(reason) &&
        previous.count()
      ) {
        previous.detach();
        detached.set(sessionKey, previous);
      } else await previous?.close();
      if (reason === "quit" && !options.createChild) {
        const managers = [...detached.values()];
        detached.clear();
        await Promise.all(managers.map((m) => m.close()));
      }
    });
  };
}

export default createSubagentExtension();

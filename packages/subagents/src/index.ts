import type {
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { messageRenderers } from "./presentation.js";
import {
  loadDefinitions,
  readSettings,
  type AgentDefinition,
} from "./definitions.js";
import { Manager } from "./manager.js";
import { registerSpawn, registerTools } from "./tools.js";
import { registerPanel } from "./dock.js";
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
const key = Symbol.for("@zaberchann/pi-subagents.detached");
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

    registerTools(pi, current, child?.canSpawn ? () => definitions : undefined);
    for (const [type, renderer] of messageRenderers)
      pi.registerMessageRenderer(type, renderer);
    const panel = child ? undefined : registerPanel(pi);

    let settings = child?.settings;
    function attach(ctx: ExtensionContext) {
      const warn = (message: string) =>
        ctx.hasUI
          ? ctx.ui.notify(message, "warning")
          : process.emitWarning(message);
      definitions = loadDefinitions(ctx, options, warn);
      if (!settings) {
        // Only session_start has the root's working directory and trust decision.
        settings = readSettings(ctx, options);
        if (settings.maxDepth > 0)
          registerSpawn(pi, current, () => definitions);
      }
      const sender: Sender = {
        pi,
        ctx,
        definitions,
        options,
        extension: createSubagentExtension,
        settings,
        changed: panel?.refresh,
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
        if (ctx.mode === "tui") panel?.mount(ctx, manager);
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

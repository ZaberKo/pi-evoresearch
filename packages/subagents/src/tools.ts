import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { AgentDefinition } from "./definitions.js";
import type { AgentManager, Delivery, Info } from "./runtime-types.js";

const id = Type.String({
  description: "Six-character agent ID.",
  pattern: "^[a-z0-9]{6}$",
});
const nonempty = (description: string) =>
  Type.String({ description, pattern: "\\S" });
// Node timers use signed 32-bit milliseconds. Larger values fire immediately.
const wait = (description: string) =>
  Type.Optional(
    Type.Number({
      description,
      minimum: 0,
      maximum: Math.floor(0x7fffffff / 1000),
    }),
  );
const strict = { additionalProperties: false };
const spawnDescription =
  "Start one asynchronous subagent. Call once per task. Results arrive automatically. Use fork to copy this conversation or choose a fresh agent (default general).";

// Pi drops null optional fields during schema validation. Reject null first.
function prepareWait<T>(args: unknown): T {
  if ((args as { wait?: unknown } | null)?.wait === null)
    throw new Error(
      "wait must be a finite, non-negative number of seconds. Use 0 to return immediately.",
    );
  return args as T;
}

function text(content: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text: content }], details };
}

function received(delivery: Delivery) {
  return text(delivery.content, {
    delivery_id: delivery.id,
    from: delivery.from,
  });
}

function summary(info: Info) {
  return `${info.id} · ${info.agent_type} · ${info.status} · ${info.description}`;
}

export function registerTools(
  pi: ExtensionAPI,
  current: () => { manager: AgentManager; self: string },
  definitions: () => AgentDefinition[],
) {
  pi.registerTool({
    name: "subagent_spawn",
    label: "Start subagent",
    description: spawnDescription,
    prepareLoadout() {
      const list = definitions()
        .map((d) => `${d.name}: ${d.description}`)
        .join("\n");
      return {
        descriptions: { subagent_spawn: [spawnDescription, list].join("\n") },
      };
    },
    parameters: Type.Object(
      {
        agent_type: Type.Optional(nonempty("Agent name or fork.")),
        description: nonempty("Short title for this task."),
        task: nonempty("Instructions, scope, context and expected result."),
        model: Type.Optional(
          nonempty(
            "Model ID or provider/model. Defaults to the agent or parent model.",
          ),
        ),
        effort: Type.Optional(
          Type.String({
            description:
              "Thinking level. Defaults to the agent or parent setting.",
            enum: [
              "inherit",
              "off",
              "minimal",
              "low",
              "medium",
              "high",
              "xhigh",
              "max",
            ],
          }),
        ),
        cwd: Type.Optional(
          nonempty("Working directory, relative to the parent or absolute."),
        ),
      },
      strict,
    ),
    async execute(_call, params) {
      const { manager, self } = current();
      const info = manager.spawn(self, params);
      return text(summary(info), { ...info });
    },
    renderCall(args, theme) {
      return new Text(
        theme.fg("toolTitle", theme.bold(args.agent_type || "general")) +
          "  " +
          (args.description ?? ""),
        0,
        0,
      );
    },
  });
  pi.registerTool({
    name: "subagent_status",
    label: "Subagent status",
    description:
      "List direct subagents or inspect one by ID, including its latest result.",
    parameters: Type.Object({ id: Type.Optional(id) }, strict),
    async execute(_call, { id }) {
      const { manager, self } = current();
      const agents = manager.status(self, id);
      if (!agents.length) return text("No subagents.");
      return text(
        agents
          .map((a) => summary(a) + (id && a.result ? "\n" + a.result : ""))
          .join("\n"),
      );
    },
  });
  pi.registerTool({
    name: "send_message",
    exposure: "model-only",
    prepareArguments: prepareWait,
    label: "Send a message",
    description:
      "Send a message to your parent or a direct subagent. Busy agents receive it after their current task. An idle subagent continues its existing conversation.",
    parameters: Type.Object(
      {
        id,
        message: nonempty("Message to deliver."),
        wait: wait(
          "Seconds to wait for a reply. Omit or use 0 to return immediately.",
        ),
      },
      strict,
    ),
    async execute(_call, { id, message, wait }, signal) {
      const { manager, self } = current();
      const reply = await manager.send(self, id, message, wait, signal);
      return reply
        ? received(reply)
        : text(`Message sent to ${id}.` + (wait ? " No reply yet." : ""));
    },
  });
  pi.registerTool({
    name: "subagent_wait",
    exposure: "model-only",
    prepareArguments: prepareWait,
    executionMode: "sequential",
    label: "Wait for subagents",
    description:
      "Wait for a message or result from any of your direct subagents. A timeout leaves them running.",
    parameters: Type.Object(
      {
        ids: Type.Optional(
          Type.Array(id, {
            minItems: 1,
            uniqueItems: true,
            description: "Limit the wait to these subagents.",
          }),
        ),
        wait: wait(
          "Seconds to wait. Defaults to 60. Use 0 to check immediately.",
        ),
      },
      strict,
    ),
    async execute(_call, { ids, wait }, signal) {
      const { manager, self } = current();
      const reply = await manager.wait(self, ids, wait, signal);
      if (reply) return received(reply);
      const agents = manager
        .status(self)
        .filter((a) => !ids || ids.includes(a.id));
      return text(
        agents.length ? agents.map(summary).join("\n") : "No subagents.",
      );
    },
  });
  pi.registerTool({
    name: "subagent_stop",
    label: "Stop subagent",
    description:
      "Permanently stop a direct subagent and its descendants. Their conversation history remains available.",
    parameters: Type.Object({ id }, strict),
    async execute(_call, { id }) {
      const { manager, self } = current();
      manager.status(self, id); // Enforce direct ownership even when the caller is the root.
      await manager.stop(self, id);
      return text(`Stopped ${id} and its descendants.`);
    },
  });
}

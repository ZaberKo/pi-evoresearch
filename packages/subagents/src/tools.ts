import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnRenderer, sendRenderer } from "./presentation.js";
import { Type } from "typebox";
import { effortLevels, type AgentDefinition } from "./definitions.js";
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
  "Start one asynchronous subagent in your working directory. No separate worktree is created. Results arrive automatically.";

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

function status({ id, status }: Info) {
  return { id, status };
}

function summary(info: Info) {
  return {
    ...status(info),
    agent_type: info.agent_type,
    description: info.description,
  };
}

type Current = () => { manager: AgentManager; self: string };

export function registerSpawn(
  pi: ExtensionAPI,
  current: Current,
  definitions: () => AgentDefinition[],
) {
  pi.registerTool({
    name: "subagent_spawn",
    label: "Start subagent",
    description: spawnDescription,
    prepareLoadout() {
      const list = definitions().map((d) => `- ${d.name}: ${d.description}`);
      return {
        descriptions: {
          subagent_spawn: [
            spawnDescription,
            "",
            "Available agent types:",
            ...list,
            "- fork: Continue from a copy of your conversation and system prompt.",
          ].join("\n"),
        },
      };
    },
    parameters: Type.Object(
      {
        agent_type: Type.Optional(
          nonempty(
            "Agent type (default: general). Every type except fork starts without your conversation.",
          ),
        ),
        description: nonempty("Short title for this task."),
        task: nonempty("Instructions, scope, context and expected result."),
        model: Type.Optional(
          nonempty(
            "Model ID or provider/model. Defaults to the agent or parent model.",
          ),
        ),
        effort: Type.Optional(
          Type.Union([Type.String({ enum: [...effortLevels] }), Type.Null()], {
            description:
              "Thinking level. Omit or pass null to use the agent setting, then the parent’s level.",
          }),
        ),
      },
      strict,
    ),
    async execute(_call, params) {
      const { manager, self } = current();
      const info = manager.spawn(self, params);
      return text(JSON.stringify(status(info)), { ...info });
    },
    ...spawnRenderer,
  });
}

export function registerTools(
  pi: ExtensionAPI,
  current: Current,
  definitions?: () => AgentDefinition[],
) {
  if (definitions) registerSpawn(pi, current, definitions);
  pi.registerTool({
    name: "subagent_status",
    label: "Subagent status",
    description:
      "List direct subagents or inspect one by ID, including its latest result.",
    parameters: Type.Object({ id: Type.Optional(id) }, strict),
    async execute(_call, { id }) {
      const { manager, self } = current();
      const agents = manager.status(self, id);
      if (!id) return text(JSON.stringify(agents.map(summary)));
      const agent = agents[0]!; // The manager rejects unknown IDs.
      const lines = [
        `ID: ${agent.id}`,
        `Agent type: ${agent.agent_type}`,
        `Status: ${agent.status}`,
        `Description: ${agent.description}`,
      ];
      if (agent.result)
        lines.push("Result:", "<result>", agent.result, "</result>");
      return text(lines.join("\n"));
    },
  });
  pi.registerTool({
    name: "send_message",
    ...sendRenderer,
    exposure: "model-only",
    prepareArguments: prepareWait,
    label: "Send a message",
    description:
      "Send a message to your parent or a direct subagent. A running agent receives it after finishing its current work, or immediately if it is already waiting for your message. A message resumes an idle, failed or interrupted subagent. Stopped subagents cannot resume.",
    parameters: Type.Object(
      {
        id,
        message: nonempty("Message to deliver."),
        wait: wait(
          "Seconds to wait for the first new message or result from the recipient. A timeout does not cancel delivery. Omit or use 0 to return immediately.",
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
      "Wait for the first message or result from any selected direct subagent. If none are running or the wait expires, return their statuses without stopping them.",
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
      return text(JSON.stringify(agents.map(status)));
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

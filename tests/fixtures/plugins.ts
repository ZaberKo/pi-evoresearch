import {
  fauxAssistantMessage,
  fauxToolCall,
  type ToolCall,
} from "@earendil-works/pi-ai";
import type {
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import backgroundBash, {
  renderJob,
} from "../../packages/background-bash/src/index.js";
import { previewNotifications } from "../../packages/background-bash/tests/fixtures/notifications.js";
import { registerTools } from "../../packages/subagents/src/tools.js";
import { messageRenderers } from "../../packages/subagents/src/presentation.js";
import { registerPanel } from "../../packages/subagents/src/dock.js";
import {
  leadUpdate,
  raceUpdate,
  previewAssignment,
  previewTasks,
} from "../../packages/subagents/tests/fixtures/tasks.js";
import { previewPi } from "../support/preview-pi.js";

const tasks = previewTasks(true);
const notifications = previewNotifications();

function conversation(session: SessionManager) {
  const user = (content: string) =>
    session.appendMessage({ role: "user", content, timestamp: Date.now() });
  function reply(content: string | ToolCall) {
    session.appendMessage({
      ...fauxAssistantMessage(content, {
        stopReason: typeof content === "string" ? "stop" : "toolUse",
      }),
      provider: "demo",
      model: "code",
    });
  }
  function tool(
    name: string,
    args: ToolCall["arguments"],
    output: string,
    details?: Record<string, string>,
  ) {
    const call = fauxToolCall(name, args);
    reply(call);
    session.appendMessage({
      role: "toolResult",
      toolName: name,
      toolCallId: call.id,
      isError: false,
      details,
      timestamp: Date.now(),
      content: [{ type: "text", text: output }],
    });
  }

  user(
    "Two clients requesting the same key sometimes trigger two writes. Can you fix that without changing the cache API?",
  );
  reply(
    "I’ll check for key collisions and trace what happens when both clients miss the cache at once.",
  );
  const lead = tasks.all().find((a) => a.id === "a7xm2q");
  const reviewer = tasks.all().find((a) => a.id === "ep57na");
  if (!lead || !reviewer?.result)
    throw new Error("Missing cache tasks in the Pi preview.");
  for (const agent of [lead, reviewer]) {
    const { id, agent_type, description } = agent;
    tool(
      "subagent_spawn",
      {
        agent_type,
        description,
        task: previewAssignment(description),
      },
      JSON.stringify({ id, status: "running" }),
      { id, agent_type, model: agent.model, effort: agent.effort },
    );
  }

  const { job, message } = notifications[0]!;
  tool(
    "background_bash",
    { command: job.command, description: job.description, wait: 0 },
    renderJob({ ...job, status: "running", exit_code: undefined }, false, {
      receipt: true,
    }),
  );
  tool(
    "send_message",
    { id: lead.id, message: "Keep the public API unchanged." },
    `Message sent to ${lead.id}.`,
  );
  tool(
    "read",
    { path: "tests/cache.test.ts" },
    [
      'it("reuses the cached value", async () => {',
      '  await load("a");',
      '  await load("a");',
      "  expect(cache.set).toHaveBeenCalledTimes(1);",
      "});",
    ].join("\n"),
  );
  session.appendCustomMessageEntry(
    "subagent.message",
    `Message from ${lead.id}:\n${leadUpdate}`,
    true,
  );
  reply(
    "The race is in `load()`. We can share the pending request without changing the public API.",
  );
  user("Do the existing tests catch that race?");
  session.appendCustomMessageEntry(
    message.customType,
    message.content,
    message.display,
    message.details,
  );
  reply(
    "The existing tests passed, but they only check sequential reads. We still need to start two reads together and verify that **only one write** reaches the cache.",
  );
  session.appendCustomMessageEntry(
    "subagent.completion",
    `Subagent ${reviewer.id} finished.\n${reviewer.description}\n${reviewer.result}`,
    true,
  );
  session.appendCustomMessageEntry(
    "subagent.message",
    `Message from d9q4hy:\n${raceUpdate}`,
    true,
  );
  reply(
    "I’ll keep the key format and add tests for concurrent reads and retries.",
  );
}

const controls: ExtensionFactory = (pi) => {
  registerTools(
    pi,
    () => {
      throw new Error("Preview only.");
    },
    () => [],
  );
  for (const [type, renderer] of messageRenderers)
    pi.registerMessageRenderer(type, renderer);
  const panel = registerPanel(pi);
  pi.on("session_start", (_event, ctx) => panel.mount(ctx, tasks));
  let index = 0;
  pi.registerCommand("preview-job", {
    description: "Show the next sample background job notification",
    handler: async () => {
      index = (index + 1) % notifications.length;
      pi.sendMessage(notifications[index]!.message, { triggerTurn: false });
    },
  });
};

await previewPi("pnpm dev:pi", [backgroundBash, controls], conversation);

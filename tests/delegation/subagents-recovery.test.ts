import { expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { AssistantActivity } from "../../src/delegation/activity.js";
import { reference } from "../../src/pi/context.js";
import { usageScopeType } from "../../src/pi/usage.js";
import { createResearchSession } from "../support/research-session.js";
import {
  contextConfig,
  createContextRuntime,
  createContextSource,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("restores a completion saved by both trackers without delivering it twice", async () => {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const manager = createContextSource(root);
  manager.appendCustomEntry(usageScopeType, {
    session_id: manager.getSessionId(),
  });
  const oldActivity = new AssistantActivity(() => manager);
  const oldApi = {
    events: {},
    on() {},
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const message = {
    customType: "subagent-notify",
    content: "RECOVER_ONCE: the background inspection completed.",
    display: false,
    details: {
      runs: [
        {
          runId: "saved-helper",
          agent: "delegate",
          status: "completed",
          source: "async",
        },
      ],
    },
  };
  oldActivity.lifecycle("started", {
    id: "saved-helper",
    sessionId: manager.getSessionId(),
    timestamp: 1,
  });
  oldActivity.wrapPi(oldApi).sendMessage(message, { triggerTurn: true });
  oldActivity.lifecycle("complete", {
    id: "saved-helper",
    sessionId: manager.getSessionId(),
    timestamp: 2,
    notificationDeliveredAt: 2,
  });
  oldActivity.lifecycle("process_terminal", {
    runId: "saved-helper",
    state: "observed",
  });
  manager.appendCustomEntry("subagent-notify-pending", { message });

  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses(
    Array.from({ length: 8 }, () =>
      fauxAssistantMessage("Recovered inspection acknowledged."),
    ),
  );
  const runtime = await createContextRuntime(agentDir, fake.provider);
  let restored: typeof manager | undefined;
  const activity = new AssistantActivity(() => restored);
  const handle = await createResearchSession({
    role: "worker",
    cwd: root,
    configRoot: root,
    agentDir,
    config: contextConfig,
    initialPrompt: "",
    sessionRef: reference(manager),
    modelRuntime: runtime,
    activity,
  });
  restored = handle.manager;
  try {
    // Let upstream's scheduled replay run if it found an undelivered notice.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.state.callCount).toBe(0);
    await handle.promptWhenReady("Continue from the recovered inspection.");
    await handle.session.waitForIdle();
    expect(fake.state.callCount).toBe(1);
    expect(
      handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "subagent-notify" &&
            entry.content === message.content,
        ),
    ).toHaveLength(1);
    expect(activity.ready(handle.session.isIdle)).toBe(true);
  } finally {
    await handle.dispose();
  }
});

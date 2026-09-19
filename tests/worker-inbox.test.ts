import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelRuntime,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  Type,
} from "@earendil-works/pi-ai";
import { DEFAULT_CONFIG } from "../src/config/index.js";
import {
  createResearchSession,
  type ResearchSession,
} from "./support/research-session.js";
import type { InboxMessage, TaskSpec } from "../src/protocol/index.js";
import { inboxMessageIds, WorkerInbox } from "../src/runner/worker-inbox.js";
import { durableSessionReference } from "../src/runner/lifecycle.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function result(worker: string): InboxMessage {
  return {
    research_id: "research",
    message_id: "result-" + worker,
    role: "researcher",
    worker_id: worker,
    kind: "result",
    mode: "queue",
    text: "Worker " + worker + " completed.",
    created_at: Date.now(),
    acknowledged_at: null,
  };
}
async function setup(options: {
  pending: InboxMessage[];
  render?: (message: InboxMessage) => Promise<string>;
  isClosing?: () => boolean;
  tools?: ToolDefinition[];
  followUpMode?: "all";
}) {
  const root = mkdtempSync(join(tmpdir(), "evoresearch-inbox-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  if (options.followUpMode)
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ followUpMode: options.followUpMode }),
    );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 64000, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const errors: unknown[] = [];
  let handle!: ResearchSession;
  const inbox = new WorkerInbox({
    pending: () => options.pending.filter((m) => !m.acknowledged_at),
    seen: () => (handle ? inboxMessageIds(handle.manager) : new Set()),
    render:
      options.render ??
      (async (m) => m.text + "\nFull report for " + m.worker_id),
    isClosing: options.isClosing ?? (() => false),
    onError: (error) => errors.push(error),
  });
  handle = await createResearchSession({
    role: "researcher",
    cwd: root,
    configRoot: root,
    agentDir,
    config: {
      ...DEFAULT_CONFIG,
      roles: {
        ...DEFAULT_CONFIG.roles,
        researcher: { model: "faux/test", thinking: "off" },
      },
    },
    task: {} as TaskSpec,
    initialPrompt: "Continue the research.",
    modelRuntime: runtime,
    customTools: options.tools,
    extensionFactories: [inbox.extension],
  });
  return { handle, inbox, fake, errors };
}

it.each([undefined, "all"] as const)(
  "materializes one Worker batch at native dequeue, preserving Pi mode %s",
  async (followUpMode) => {
    const started = deferred(),
      releaseTool = deferred(),
      loading = deferred(),
      releaseReport = deferred();
    const pending: InboxMessage[] = [];
    const { handle, inbox, fake, errors } = await setup({
      pending,
      followUpMode,
      tools: [
        {
          name: "wait_for_research",
          label: "Research",
          description: "Finish current research",
          parameters: Type.Object({}),
          async execute() {
            started.resolve();
            await releaseTool.promise;
            return {
              content: [{ type: "text", text: "Research done" }],
              details: {},
            };
          },
        },
      ],
      render: async (message) => {
        if (message.worker_id === "A") {
          loading.resolve();
          await releaseReport.promise;
        }
        return message.text + "\nFull report for " + message.worker_id;
      },
    });
    const inputs: string[] = [];
    // Capture what the actual provider receives, not only the extension's return.
    fake.setResponses([
      fauxAssistantMessage(fauxToolCall("wait_for_research", {}), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("My current research is finished."),
      ...Array.from({ length: 4 }, () => (context: { messages: unknown[] }) => {
        inputs.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("Notifications considered.");
      }),
    ]);
    let work: Promise<unknown> | undefined;
    try {
      expect(handle.session.followUpMode).toBe(followUpMode ?? "one-at-a-time");
      work = handle.session.prompt("Investigate first.");
      await started.promise;
      await handle.sendCustomMessage(
        {
          customType: "unrelated-plugin",
          content: "Unrelated plugin notification",
          display: true,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      pending.push(result("A"));
      const wake = inbox.notification()!;
      await handle.sendCustomMessage(wake, {
        triggerTurn: true,
        deliverAs: "followUp",
      });
      pending.push(result("B"));
      expect(inbox.notification()).toBeUndefined();
      expect(inboxMessageIds(handle.manager).size).toBe(0);
      releaseTool.resolve();
      await loading.promise;
      pending.push(result("C"));
      expect(inbox.notification()).toBeUndefined();
      releaseReport.resolve();
      await work;

      expect(errors).toEqual([]);
      expect(inputs).toHaveLength(followUpMode === "all" ? 1 : 2);
      if (!followUpMode) expect(inputs[0]).not.toContain("Full report for A");
      expect(inputs.at(-1)).toContain("Full report for A");
      expect(inputs.at(-1)).toContain("Full report for B");
      expect(inputs.at(-1)).not.toContain("Full report for C");
      expect(inputs.join("\n")).not.toContain("Worker results are waiting");
      expect([...inboxMessageIds(handle.manager)]).toEqual([
        "result-A",
        "result-B",
      ]);
      expect(pending.every((m) => m.acknowledged_at === null)).toBe(true);
      await durableSessionReference(handle.manager);
      const saved = SessionManager.open(handle.sessionRef().file_path);
      expect([...inboxMessageIds(saved)]).toEqual(["result-A", "result-B"]);
      expect(readFileSync(handle.sessionRef().file_path, "utf8")).toContain(
        "Full report for B",
      );

      // A recovery before acknowledgement still excludes the durable A/B batch.
      const recovered = new WorkerInbox({
        pending: () => pending.filter((m) => !m.acknowledged_at),
        seen: () => inboxMessageIds(saved),
        render: async (m) => m.text,
        isClosing: () => false,
        onError: () => {},
      });
      pending[2]!.acknowledged_at = Date.now();
      expect(recovered.notification()).toBeUndefined();
      pending[2]!.acknowledged_at = null;
      await handle.sendCustomMessage(inbox.notification()!, {
        triggerTurn: true,
        deliverAs: "followUp",
      });
      const batches = handle.manager
        .getBranch()
        .filter(
          (e) =>
            e.type === "custom_message" && e.customType === "evoresearch-inbox",
        );
      expect(batches).toHaveLength(2);
      expect(batches[1]).toMatchObject({
        details: { message_ids: ["result-C"] },
      });
      expect(inbox.notification()).toBeUndefined();
      expect(handle.session.followUpMode).toBe(followUpMode ?? "one-at-a-time");
    } finally {
      releaseTool.resolve();
      releaseReport.resolve();
      await work?.catch(() => {});
      await handle.dispose();
    }
  },
);

it("leaves a queued batch for the successor when the Researcher closes", async () => {
  const pending = [result("A")];
  let closing = false;
  const { handle, inbox, fake } = await setup({
    pending,
    isClosing: () => closing,
  });
  fake.setResponses([fauxAssistantMessage("Closing.")]);
  try {
    const wake = inbox.notification()!;
    closing = true;
    await handle.sendCustomMessage(wake, {
      triggerTurn: true,
      deliverAs: "followUp",
    });
    expect(inboxMessageIds(handle.manager).size).toBe(0);
    expect(pending[0]!.acknowledged_at).toBeNull();
    closing = false;
    expect(inbox.notification()).toBeDefined();
  } finally {
    await handle.dispose();
  }
});

it("does not mark a failed report load as delivered", async () => {
  const pending = [result("A")];
  const { handle, inbox, fake, errors } = await setup({
    pending,
    render: async () => {
      throw new Error("missing committed report");
    },
  });
  fake.setResponses([fauxAssistantMessage("Report unavailable.")]);
  try {
    await handle.sendCustomMessage(inbox.notification()!, {
      triggerTurn: true,
      deliverAs: "followUp",
    });
    expect(errors).toHaveLength(1);
    expect(inboxMessageIds(handle.manager).size).toBe(0);
    expect(inbox.notification()).toBeDefined();
  } finally {
    await handle.dispose();
  }
});

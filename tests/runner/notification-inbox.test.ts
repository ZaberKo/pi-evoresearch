import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  AssistantMessageComponent,
  CustomMessageComponent,
  initTheme,
  ModelRuntime,
  SessionManager,
  UserMessageComponent,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { workerUpdates } from "../../src/roles/worker-output.js";
import { DEFAULT_CONFIG } from "../../src/config/index.js";
import type { InboxMessage } from "../../src/protocol/index.js";
import { durableSessionReference } from "../../src/runner/lifecycle.js";
import {
  inboxMessageIds,
  NotificationInbox,
} from "../../src/runner/notification-inbox.js";
import { ConversationView } from "../../src/ui/conversation.js";
import {
  createResearchSession,
  type ResearchSession,
} from "../support/research-session.js";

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
  extensions?: ExtensionFactory[];
}) {
  const root = mkdtempSync(join(tmpdir(), "evoresearch-inbox-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      followUpMode: options.followUpMode,
      retry: { enabled: false },
    }),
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
  const inbox = new NotificationInbox({
    pending: () => options.pending.filter((m) => !m.acknowledged_at),
    seen: () => (handle ? inboxMessageIds(handle.manager) : new Set()),
    send: (messages) => handle.sendNotificationBatch(messages),
    render: options.render ?? (async (m) => m.text),
    isClosing: options.isClosing ?? (() => false),
    hasQueuedMessages: () => handle?.session.agent.hasQueuedMessages() ?? false,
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
        researcher: { model: "faux/test", thinkingLevel: "off" },
      },
    },
    initialPrompt: "Continue the research.",
    modelRuntime: runtime,
    customTools: options.tools,
    extensionFactories: [inbox.extension, ...(options.extensions ?? [])],
  });
  return { handle, inbox, fake, errors };
}

it("does not enqueue the same report again while input preparation delays delivery", async () => {
  const preparing = deferred(),
    release = deferred();
  const pending: InboxMessage[] = [];
  const { handle, inbox, fake } = await setup({
    pending,
    extensions: [
      (pi) => {
        pi.on("before_agent_start", async () => {
          preparing.resolve();
          await release.promise;
        });
      },
    ],
  });
  fake.setResponses(
    Array.from({ length: 4 }, () => fauxAssistantMessage("Done")),
  );
  const work: Promise<unknown>[] = [];
  try {
    work.push(handle.promptWhenReady("Current request"));
    await preparing.promise;
    pending.push(result("A"));
    const target = {
      get isIdle() {
        return handle.session.isIdle;
      },
      sendCustomMessage: handle.sendCustomMessage,
    };
    work.push(inbox.wakeWhenIdle(target));
    await new Promise((resolve) => setTimeout(resolve, 20));
    work.push(inbox.wakeWhenIdle(target));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release.resolve();
    await Promise.all(work);
    const batches = handle.manager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "evoresearch-inbox",
      );
    expect(batches).toHaveLength(1);
  } finally {
    release.resolve();
    await Promise.allSettled(work);
    await handle.dispose();
  }
});

it("retries a report after asynchronous acceptance fails before recording it", async () => {
  const pending: InboxMessage[] = [];
  const { handle, inbox, fake } = await setup({ pending });
  fake.setResponses([fauxAssistantMessage("Report considered.")]);
  pending.push(result("A"));
  try {
    const send = vi
      .spyOn(handle, "sendNotificationBatch")
      .mockRejectedValueOnce(new Error("Input preparation failed"));
    await expect(inbox.wakeWhenIdle(handle.session)).rejects.toThrow(
      "Input preparation failed",
    );
    send.mockRestore();
    expect(inboxMessageIds(handle.manager).size).toBe(0);

    await inbox.wakeWhenIdle(handle.session);
    expect([...inboxMessageIds(handle.manager)]).toEqual(["result-A"]);
    expect(fake.state.callCount).toBe(1);
  } finally {
    await handle.dispose();
  }
});

it("delivers new reports at settlement while an earlier idle wake is still running", async () => {
  const pending: InboxMessage[] = [];
  const { handle, inbox, fake } = await setup({ pending });
  fake.setResponses([
    () => {
      pending.push(result("B"));
      return fauxAssistantMessage("Report A considered.");
    },
    fauxAssistantMessage("Report B considered."),
  ]);
  pending.push(result("A"));
  try {
    await inbox.wakeWhenIdle(handle.session);
    const batches = handle.manager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "evoresearch-inbox",
      );
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject({
      details: { message_ids: ["result-A"] },
    });
    expect(batches[1]).toMatchObject({
      details: { message_ids: ["result-B"] },
    });
    expect(fake.state.callCount).toBe(2);
  } finally {
    await handle.dispose();
  }
});

it.each(["boundary", "idle"])(
  "renders %s completion reports live exactly once, matching saved history",
  async (mode) => {
    initTheme("dark", false);
    const pending = mode === "boundary" ? [result("A")] : [];
    const { handle, inbox, fake, errors } = await setup({ pending });
    const view = new ConversationView(
      { requestRender() {} } as TUI,
      handle.manager.getCwd(),
    );
    const snapshot = () =>
      JSON.parse(JSON.stringify(handle.manager.getBranch()));
    view.reset(snapshot());
    const unsubscribe = handle.session.subscribe((event) => {
      // Match the JSON transport used by the remote TUI.
      view.event(JSON.parse(JSON.stringify(event)));
    });
    fake.setResponses([
      fauxAssistantMessage("Finished current work."),
      fauxAssistantMessage("Handled the Worker report."),
    ]);
    try {
      await handle.session.prompt("Finish current work.");
      if (mode === "idle") {
        pending.push(result("A"));
        await inbox.wakeWhenIdle(handle.session);
      }
      expect(errors).toEqual([]);
      expect(fake.state.callCount).toBe(2);
      for (const [kind, count] of [
        [UserMessageComponent, 1],
        [AssistantMessageComponent, 2],
        [CustomMessageComponent, 1], // The inbox; initialization no longer adds a custom task message.
      ] as const)
        expect(
          view.components.filter((item) => item instanceof kind),
        ).toHaveLength(count);
      const render = () =>
        view.components.flatMap((item) => item.render(110)).join("\n");
      const live = render();
      expect(live).toContain("Worker A completed.");
      expect(live).not.toContain("Worker updates");
      view.reset(snapshot());
      expect(render()).toBe(live);
    } finally {
      unsubscribe();
      view.dispose();
      await handle.dispose();
    }
  },
);

it("batches failed, abandoned and cancelled Workers at settlement alongside measured results", async () => {
  const pending = [
    result("measured"),
    ...["worker_problem", "worker_abandoned", "worker_cancelled"].map(
      (kind) => ({ ...result(kind), kind }),
    ),
  ];
  const { handle, fake, errors } = await setup({ pending });
  fake.setResponses([
    fauxAssistantMessage("Finish current investigation."),
    (context) => {
      const text = JSON.stringify(context.messages);
      for (const message of pending) expect(text).toContain(message.text);
      return fauxAssistantMessage("Considered all four outcomes.");
    },
  ]);
  try {
    await handle.session.prompt("Investigate.");
    expect(fake.state.callCount).toBe(2);
    expect(errors).toEqual([]);
    const batches = handle.manager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "evoresearch-inbox",
      );
    expect(batches).toHaveLength(1);
    expect([...inboxMessageIds(handle.manager)]).toEqual(
      pending.map((message) => message.message_id),
    );
  } finally {
    await handle.dispose();
  }
});

it("delivers all notices in order even when there is no result to omit", () => {
  const notices = Array.from({ length: 180 }, (_, i) => ({
    item: { kind: "worker_problem" },
    text: `Worker ${i} failed.\n${"x".repeat(3000)}`,
  }));
  const batch = workerUpdates(notices);
  expect(batch.length).toBeGreaterThan(500000);
  expect(batch).toContain("[1/180] Worker 0 failed.");
  expect(batch).toContain("[180/180] Worker 179 failed.");
});

it("retains Worker identities and reports when a batch of inline results is too large", async () => {
  const pending = ["a", "b"].map((id) => ({
    ...result(id),
    text: `Worker ${id} completed.\nReport: /${id}\nResult: {"trace":"${id.repeat(id === "a" ? 120000 : 390000)}"}`,
  }));
  const { handle, inbox } = await setup({ pending });
  try {
    await inbox.recordBeforeRequest(handle.manager);
    const entry = handle.manager.getBranch().at(-1);
    expect(entry).toMatchObject({
      type: "custom_message",
      details: { message_ids: ["result-a", "result-b"] },
    });
    const text = JSON.stringify(entry);
    expect(text).toContain("Report: /a");
    expect(text).toContain("Report: /b");
    expect(text).toContain("a".repeat(100));
    expect(text).not.toContain("b".repeat(100));
    expect(text).toContain("Use get_worker");
  } finally {
    await handle.dispose();
  }
});

it.each([undefined, "all"] as const)(
  "batches reports after ordinary queues drain, preserving Pi mode %s",
  async (followUpMode) => {
    const started = deferred(),
      releaseTool = deferred();
    const loading = deferred(),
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
        return message.text + "\nNotification for " + message.worker_id;
      },
    });
    const inputs: string[] = [];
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
      work = handle.session.prompt("Investigate first.");
      await started.promise;
      await handle.sendCustomMessage(
        { customType: "other", content: "First queued input", display: true },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      pending.push(result("A"));
      await inbox.wakeWhenIdle(handle.session);
      await handle.sendCustomMessage(
        { customType: "other", content: "Later queued input", display: true },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      pending.push(result("B"));
      expect(inboxMessageIds(handle.manager).size).toBe(0);
      releaseTool.resolve();
      await loading.promise;
      pending.push(result("C"));
      // Concurrent polling cannot claim the batch being prepared at settlement.
      await inbox.wakeWhenIdle(handle.session);
      releaseReport.resolve();
      await work;

      expect(errors).toEqual([]);
      const queuedRequests = followUpMode === "all" ? 1 : 2;
      expect(inputs).toHaveLength(queuedRequests + 2);
      for (const input of inputs.slice(0, queuedRequests))
        expect(input).not.toContain("Notification for A");
      expect(inputs[queuedRequests]).toContain("Later queued input");
      expect(inputs[queuedRequests]).toContain("Notification for A");
      expect(inputs[queuedRequests]).toContain("Notification for B");
      expect(inputs[queuedRequests]).not.toContain("Notification for C");
      expect(inputs.at(-1)).toContain("Notification for C");
      expect(inputs.join("\n")).not.toContain("evoresearch-worker-wakeup");
      const batches = handle.manager
        .getBranch()
        .filter(
          (e) =>
            e.type === "custom_message" && e.customType === "evoresearch-inbox",
        );
      expect(batches).toHaveLength(2);
      expect(batches[0]).toMatchObject({
        details: { message_ids: ["result-A", "result-B"] },
      });
      expect(batches[1]).toMatchObject({
        details: { message_ids: ["result-C"] },
      });
      expect(pending.every((m) => m.acknowledged_at === null)).toBe(true);
      await durableSessionReference(handle.manager);
      const saved = SessionManager.open(handle.sessionRef().file_path);
      expect([...inboxMessageIds(saved)]).toEqual([
        "result-A",
        "result-B",
        "result-C",
      ]);
      // Recovery before SQLite acknowledgement still excludes recorded batches.
      const recovered = new NotificationInbox({
        pending: () => pending,
        seen: () => inboxMessageIds(saved),
        send: (messages) => handle.sendNotificationBatch(messages),
        render: async () => {
          throw new Error("already delivered");
        },
        isClosing: () => false,
        hasQueuedMessages: () => handle.session.agent.hasQueuedMessages(),
        onError: (error) => {
          throw error;
        },
      });
      const calls = fake.state.callCount;
      await recovered.wakeWhenIdle(handle.session);
      expect(fake.state.callCount).toBe(calls);
      expect(handle.session.followUpMode).toBe(followUpMode ?? "one-at-a-time");
    } finally {
      releaseTool.resolve();
      releaseReport.resolve();
      await work?.catch(() => {});
      await handle.dispose();
    }
  },
);

it("wakes an idle Researcher once and merges all available results", async () => {
  const pending: InboxMessage[] = [];
  const loading = deferred(),
    release = deferred();
  const { handle, inbox, fake, errors } = await setup({
    pending,
    render: async (m) => {
      loading.resolve();
      await release.promise;
      return m.text;
    },
  });
  fake.setResponses([
    fauxAssistantMessage("Idle."),
    fauxAssistantMessage("Reports handled."),
  ]);
  try {
    await handle.session.prompt("Finish current work.");
    pending.push(result("A"), result("B"));
    const wake = inbox.wakeWhenIdle(handle.session);
    await loading.promise;
    await inbox.wakeWhenIdle(handle.session);
    release.resolve();
    await wake;
    expect(errors).toEqual([]);
    expect(fake.state.callCount).toBe(2);
    expect([...inboxMessageIds(handle.manager)]).toEqual([
      "result-A",
      "result-B",
    ]);
    await inbox.wakeWhenIdle(handle.session);
    expect(fake.state.callCount).toBe(2);
  } finally {
    release.resolve();
    await handle.dispose();
  }
});

it.each([undefined, "all"] as const)(
  "delivers mixed notifications as one model request with Pi mode %s",
  async (followUpMode) => {
    const pause = {
      ...result("pause"),
      worker_id: null,
      kind: "pause",
      text: "New proposals paused.",
    };
    const resume = {
      ...result("resume"),
      worker_id: null,
      kind: "resume",
      text: "New proposals resumed.",
    };
    const pending = [pause, result("A"), resume, result("B")];
    const { handle, inbox, fake, errors } = await setup({
      pending,
      followUpMode,
      render: async (message) => message.text,
    });
    fake.setResponses([
      (context) => {
        const inputs = context.messages.filter(
          (message) => message.role === "user",
        );
        expect(inputs).toHaveLength(3);
        expect(JSON.stringify(inputs[0])).toContain("Worker A completed.");
        expect(JSON.stringify(inputs[0])).toContain("Worker B completed.");
        expect(JSON.stringify(inputs[1])).toContain("New proposals paused.");
        expect(JSON.stringify(inputs[2])).toContain("New proposals resumed.");
        return fauxAssistantMessage("Batch received.");
      },
    ]);
    try {
      await inbox.wakeWhenIdle(handle.session);
      expect(fake.state.callCount).toBe(1);
      const messages = handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "evoresearch-inbox",
        );
      expect(messages).toHaveLength(3);
      expect(messages[0]).toMatchObject({
        content:
          "Worker updates (2)\n\n[1/2] Worker A completed.\n\n[2/2] Worker B completed.",
      });
      expect(
        messages.map((entry) =>
          entry.type === "custom_message" ? entry.details : undefined,
        ),
      ).toEqual([
        { kind: "worker_updates", message_ids: ["result-A", "result-B"] },
        { kind: "pause", message_ids: ["result-pause"] },
        { kind: "resume", message_ids: ["result-resume"] },
      ]);
      expect(handle.session.followUpMode).toBe(followUpMode ?? "one-at-a-time");
      expect(errors).toEqual([]);
    } finally {
      await handle.dispose();
    }
  },
);

it("includes every mixed notification before the next model request at settlement", async () => {
  const pending = [
    result("A"),
    {
      ...result("pause"),
      worker_id: null,
      kind: "pause",
      text: "Pause notification",
    },
    result("B"),
  ];
  const { handle, fake, errors } = await setup({
    pending,
    render: async (message) => message.text,
  });
  fake.setResponses([
    fauxAssistantMessage("Initial work finished."),
    (context) => {
      const text = JSON.stringify(context.messages);
      expect(text).toContain("Worker A completed.");
      expect(text).toContain("Worker B completed.");
      expect(text).toContain("Pause notification");
      return fauxAssistantMessage("Batch considered.");
    },
  ]);
  try {
    await handle.promptWhenReady("Finish this work.");
    expect(fake.state.callCount).toBe(2);
    expect([...inboxMessageIds(handle.manager)]).toEqual([
      "result-A",
      "result-B",
      "result-pause",
    ]);
    expect(errors).toEqual([]);
  } finally {
    await handle.dispose();
  }
});

it.each(["boundary", "idle"])(
  "leaves reports pending when closing during %s notification preparation",
  async (mode) => {
    const pending: InboxMessage[] = [];
    let closing = false;
    const loading = deferred(),
      release = deferred();
    const { handle, inbox, fake, errors } = await setup({
      pending,
      isClosing: () => closing,
      render: async (m) => {
        loading.resolve();
        await release.promise;
        return m.text;
      },
    });
    fake.setResponses([
      fauxAssistantMessage("Finished."),
      fauxAssistantMessage("Reports handled."),
    ]);
    try {
      if (mode === "idle") await handle.session.prompt("Finish current work.");
      pending.push(result("A"));
      const work =
        mode === "idle"
          ? inbox.wakeWhenIdle(handle.session)
          : handle.session.prompt("Finish current work.");
      await loading.promise;
      closing = true;
      release.resolve();
      await work;
      expect(errors).toEqual([]);
      expect(inboxMessageIds(handle.manager).size).toBe(0);
      expect(pending[0]!.acknowledged_at).toBeNull();
      expect(fake.state.callCount).toBe(1);
      closing = false;
      await inbox.wakeWhenIdle(handle.session);
      expect([...inboxMessageIds(handle.manager)]).toEqual(["result-A"]);
    } finally {
      release.resolve();
      await handle.dispose();
    }
  },
);

it.each(["error", "aborted"] as const)(
  "does not continue or wake after an unrecovered %s",
  async (stopReason) => {
    const pending = [result("A")];
    const { handle, inbox, fake } = await setup({ pending });
    fake.setResponses([
      fauxAssistantMessage("", {
        stopReason,
        errorMessage: "Terminal failure",
      }),
    ]);
    try {
      await handle.session.prompt("Research.");
      await inbox.wakeWhenIdle(handle.session);
      expect(fake.state.callCount).toBe(1);
      expect(inboxMessageIds(handle.manager).size).toBe(0);
    } finally {
      await handle.dispose();
    }
  },
);

it("does not wake after cancellation during run preparation, before a model request", async () => {
  const preparing = deferred(),
    release = deferred();
  const pending: InboxMessage[] = [];
  const { handle, inbox, fake } = await setup({
    pending,
    extensions: [
      (pi) => {
        pi.on("before_agent_start", async (event) => {
          if (
            event.messageType === "user" &&
            event.prompt === "Cancelled preparation"
          ) {
            preparing.resolve();
            await release.promise;
          }
        });
      },
    ],
  });
  fake.setResponses([
    fauxAssistantMessage("Finished."),
    fauxAssistantMessage("Unexpected wake."),
  ]);
  let prompt: Promise<void> | undefined;
  try {
    await handle.promptWhenReady("Finish current work.");
    prompt = handle.promptWhenReady("Cancelled preparation");
    const rejected = expect(prompt).rejects.toThrow("aborted");
    await preparing.promise;
    const aborting = handle.abort();
    release.resolve();
    await aborting;
    await rejected;
    pending.push(result("A"));
    await inbox.wakeWhenIdle(handle.session);
    expect(fake.state.callCount).toBe(1);
    expect(inboxMessageIds(handle.manager).size).toBe(0);
  } finally {
    release.resolve();
    await prompt?.catch(() => undefined);
    await handle.dispose();
  }
});

it("does not acknowledge a failed notification render or request another model turn", async () => {
  const pending = [result("A")];
  const { handle, fake, errors } = await setup({
    pending,
    render: async () => {
      throw new Error("notification formatting failed");
    },
  });
  fake.setResponses([fauxAssistantMessage("Finished.")]);
  try {
    await handle.session.prompt("Research.");
    expect(errors).toHaveLength(1);
    expect(fake.state.callCount).toBe(1);
    expect(inboxMessageIds(handle.manager).size).toBe(0);
    expect(pending[0]!.acknowledged_at).toBeNull();
  } finally {
    await handle.dispose();
  }
});

it("retries a batch discarded by a later boundary handler instead of treating it as delivered", async () => {
  const pending = [result("A")];
  let discard = true;
  const { handle, inbox, fake } = await setup({
    pending,
    extensions: [
      (pi) => {
        pi.on("agent_before_settle", () =>
          discard ? { entries: [], continue: false } : undefined,
        );
      },
    ],
  });
  fake.setResponses([
    fauxAssistantMessage("Finished."),
    fauxAssistantMessage("Reports handled."),
  ]);
  try {
    await handle.session.prompt("Research.");
    expect(inboxMessageIds(handle.manager).size).toBe(0);
    discard = false;
    await inbox.wakeWhenIdle(handle.session);
    expect([...inboxMessageIds(handle.manager)]).toEqual(["result-A"]);
    expect(fake.state.callCount).toBe(2);
  } finally {
    await handle.dispose();
  }
});

it("lets newly queued input run first when it arrives during boundary notification preparation", async () => {
  const pending = [result("A")];
  const loading = deferred(),
    release = deferred();
  const inputs: string[] = [];
  const { handle, fake, errors } = await setup({
    pending,
    render: async (m) => {
      loading.resolve();
      await release.promise;
      return "Notification for " + m.worker_id;
    },
  });
  fake.setResponses([
    fauxAssistantMessage("Finished."),
    ...Array.from({ length: 2 }, () => (context: { messages: unknown[] }) => {
      inputs.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("Handled.");
    }),
  ]);
  let work: Promise<unknown> | undefined;
  try {
    work = handle.session.prompt("Research.");
    await loading.promise;
    await handle.sendCustomMessage(
      { customType: "other", content: "New queued input", display: true },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    release.resolve();
    await work;
    expect(errors).toEqual([]);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain("New queued input");
    expect(inputs[0]).not.toContain("Notification for A");
    expect(inputs[1]).toContain("Notification for A");
    expect([...inboxMessageIds(handle.manager)]).toEqual(["result-A"]);
  } finally {
    release.resolve();
    await work;
    await handle.dispose();
  }
});

it("defers an idle batch if another conversation starts while preparing updates", async () => {
  const pending: InboxMessage[] = [];
  const loading = deferred(),
    releaseReport = deferred();
  const toolStarted = deferred(),
    releaseTool = deferred();
  const { handle, inbox, fake, errors } = await setup({
    pending,
    render: async (m) => {
      loading.resolve();
      await releaseReport.promise;
      return m.text;
    },
    tools: [
      {
        name: "wait_for_research",
        label: "Research",
        description: "Finish current research",
        parameters: Type.Object({}),
        async execute() {
          toolStarted.resolve();
          await releaseTool.promise;
          return {
            content: [{ type: "text", text: "Research done" }],
            details: {},
          };
        },
      },
    ],
  });
  fake.setResponses([
    fauxAssistantMessage("Idle."),
    fauxAssistantMessage(fauxToolCall("wait_for_research", {}), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("New work finished."),
    fauxAssistantMessage("Reports handled."),
  ]);
  let work: Promise<unknown> | undefined;
  try {
    await handle.session.prompt("Finish current work.");
    pending.push(result("A"));
    const wake = inbox.wakeWhenIdle(handle.session);
    await loading.promise;
    work = handle.session.prompt("Start new work.");
    await toolStarted.promise;
    releaseReport.resolve();
    await wake;
    expect(inboxMessageIds(handle.manager).size).toBe(0);
    releaseTool.resolve();
    await work;
    expect(errors).toEqual([]);
    expect(fake.state.callCount).toBe(4);
    expect([...inboxMessageIds(handle.manager)]).toEqual(["result-A"]);
  } finally {
    releaseReport.resolve();
    releaseTool.resolve();
    await work;
    await handle.dispose();
  }
});

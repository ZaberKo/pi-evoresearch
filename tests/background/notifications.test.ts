import { afterEach, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  initTheme,
  keyHint,
  keyText,
  ModelRuntime,
  type Theme,
  type ToolDefinition,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createResearchSession } from "../support/research-session.js";
import {
  createBackgroundExtension,
  backgroundReceipts,
} from "../../src/background/extension.js";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import { dirname } from "node:path";
import { DEFAULT_CONFIG } from "../../src/config/index.js";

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
async function setup(
  tools: ToolDefinition[] = [],
  ownership: { guard?: ProcessGuard; ownerSignal?: AbortSignal } = {},
  extensions: ExtensionFactory[] = [],
  backgroundFirst = true,
) {
  const root = mkdtempSync(join(tmpdir(), "evo-bg-notification-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false } }),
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
  const gates: ReturnType<typeof deferred>[] = [],
    errors: unknown[] = [];
  const delivery = { queued: false };
  let run = 0;
  const background = createBackgroundExtension({
    root: join(root, "jobs"),
    ...ownership,
    onError: (e) => errors.push(e),
    hasQueuedMessages: () => delivery.queued,
    evaluation: async (input, execution) => {
      const runNumber = ++run;
      const directory = join(root, "run-" + runNumber);
      mkdirSync(directory);
      const log = join(directory, "execution.log");
      writeFileSync(log, "");
      if (!input.command.startsWith("immediate")) {
        const gate = deferred();
        gates.push(gate);
        const abort = () => gate.resolve();
        execution.signal.addEventListener("abort", abort, { once: true });
        try {
          await gate.promise;
        } finally {
          execution.signal.removeEventListener("abort", abort);
        }
      }
      await execution.allocated(
        {
          evaluation_id: "eval-" + runNumber,
          run_number: runNumber,
          directory,
          code_commit: "code-sha",
          output_commit: null,
          archive_error: null,
        },
        log,
      );
      writeFileSync(
        log,
        "first line\nfinal output for " + input.command + "\nlast line\n",
      );
      execution.exited(input.command === "immediate-fail" ? 1 : 0);
      if (input.command === "immediate-fail")
        throw new Error("Experiment validation failed: missing metrics.json");
      return { exitCode: 0 };
    },
  });
  const handle = await createResearchSession({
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
    initialPrompt: "Research.",
    modelRuntime: runtime,
    customTools: tools,
    extensionFactories: backgroundFirst
      ? [background.extension, ...extensions]
      : [...extensions, background.extension],
  });
  return { background, handle, fake, gates, errors, delivery };
}
const start = (command: string, wait = 0) =>
  fauxAssistantMessage(
    fauxToolCall("background_bash", { command, evaluation: true, wait }),
    { stopReason: "toolUse" },
  );

it("keeps output out of model context until the Agent explicitly reads selected lines", async () => {
  const { handle, fake, background } = await setup();
  let log = "";
  fake.setResponses([
    start("immediate", 1),
    (ctx) => {
      expect(JSON.stringify(ctx.messages)).not.toContain(
        "final output for immediate",
      );
      const result = ctx.messages.find(
        (message) => message.role === "toolResult",
      )!;
      const record = (
        result as unknown as { details: { job: { log: string } } }
      ).details.job;
      log = record.log;
      expect(JSON.stringify(result)).toContain(log);
      expect(record).not.toHaveProperty("output");
      return fauxAssistantMessage(
        fauxToolCall("read", { path: log, offset: 2, limit: 1 }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((message) => message.role === "toolResult")
        .at(-1)!;
      expect(JSON.stringify(result)).toContain("final output for immediate");
      expect(JSON.stringify(result)).not.toContain("first line");
      expect(JSON.stringify(result)).not.toContain("last line");
      return fauxAssistantMessage(
        fauxToolCall("grep", { path: log, pattern: "^last", limit: 1 }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((message) => message.role === "toolResult")
        .at(-1)!;
      expect(result).toMatchObject({ isError: false });
      expect(JSON.stringify(result)).toContain("last line");
      expect(JSON.stringify(result)).not.toContain(
        "final output for immediate",
      );
      expect(JSON.stringify(result)).not.toContain("first line");
      return fauxAssistantMessage("Read and searched the relevant lines.");
    },
  ]);
  try {
    await handle.session.prompt(
      "Run, read the second line, then search for the last line.",
    );
    expect(fake.state.callCount).toBe(4);
    expect(readFileSync(log, "utf8")).toBe(
      "first line\nfinal output for immediate\nlast line\n",
    );
    expect(background.hasWork()).toBe(false);
  } finally {
    await handle.dispose();
  }
});

it("reports failure and its framework cause without attaching command output", async () => {
  const { handle, fake } = await setup();
  fake.setResponses([
    start("immediate-fail", 1),
    (ctx) => {
      const result = ctx.messages.find(
        (message) => message.role === "toolResult",
      )!;
      expect(result).toMatchObject({
        isError: true,
        details: { job: { status: "failed", exit_code: 1 } },
      });
      expect(JSON.stringify(result)).toContain("missing metrics.json");
      expect(JSON.stringify(result)).toContain("execution.log");
      expect(JSON.stringify(result)).not.toContain("final output for");
      return fauxAssistantMessage("Inspect the failure log next.");
    },
  ]);
  try {
    await handle.session.prompt("Run a failing experiment.");
    expect(fake.state.callCount).toBe(2);
  } finally {
    await handle.dispose();
  }
});

it("keeps native bash and delivers a short task only through its tool result", async () => {
  const { handle, fake, background, errors } = await setup();
  fake.setResponses([start("immediate", 1), fauxAssistantMessage("Done.")]);
  try {
    expect(
      handle.session.getToolDefinition("bash_job")!.parameters,
    ).not.toHaveProperty("properties.tail_lines");
    expect(handle.session.getAllTools().map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["bash", "background_bash", "bash_job"]),
    );
    await handle.session.prompt("Run a command.");
    expect(fake.state.callCount).toBe(2);
    expect(backgroundReceipts(handle.manager).size).toBe(1);
    expect(background.hasWork()).toBe(false);
    expect(
      handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "evoresearch-background-jobs",
        ),
    ).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally {
    await handle.dispose();
  }
});

it("wakes a normally idle Agent, batching multiple completed jobs without changing followUpMode", async () => {
  const { handle, fake, background, gates, errors, delivery } = await setup();
  fake.setResponses([
    start("first"),
    start("second"),
    fauxAssistantMessage("Waiting."),
    (context) => {
      const notices = context.messages.filter(
        (message) =>
          message.role === "user" &&
          JSON.stringify(message.content).includes("Background task finished."),
      );
      expect(notices).toHaveLength(2);
      expect(JSON.stringify(notices[0])).toContain("Experiment: run-1");
      expect(JSON.stringify(notices[1])).toContain("Experiment: run-2");
      return fauxAssistantMessage("Both results handled.");
    },
  ]);
  try {
    await handle.session.prompt("Start work.");
    expect(background.activeCount()).toBe(2);
    expect(fake.state.callCount).toBe(3);
    delivery.queued = true;
    for (const gate of gates) gate.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
    delivery.queued = false;
    await vi.waitFor(() =>
      expect(backgroundReceipts(handle.manager).size).toBe(2),
    );
    await handle.session.waitForIdle();
    expect(fake.state.callCount).toBe(4);
    const notifications = handle.manager
      .getBranch()
      .filter((entry) => entry.type === "custom_message")
      .filter((entry) => entry.customType === "evoresearch-background-jobs");
    expect(notifications).toHaveLength(2);
    for (const [index, notice] of notifications.entries()) {
      const ids = (notice.details as { background_receipts: string[] })
        .background_receipts;
      expect(ids).toHaveLength(1);
      expect(notice.content).toContain("Task: " + ids[0]);
      expect(notice.content).toContain("Experiment: run-" + (index + 1));
      expect(notice.content).not.toContain("---");
      expect(String(notice.content).match(/^Task: /gm)).toHaveLength(1);
    }
    expect(JSON.stringify(notifications)).not.toContain("final output for");
    expect(JSON.stringify(notifications)).toContain("execution.log");
    expect(JSON.stringify(notifications)).toContain("succeeded");
    const notice = notifications[0]!;
    const renderer = handle.session.extensionRunner.getMessageRenderer(
      notice.customType,
    );
    initTheme("dark", false);
    const theme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as Theme;
    const rendered = renderer?.(
      { ...notice, role: "custom", timestamp: Date.parse(notice.timestamp) },
      { expanded: false, outputPad: 1, keyText, keyHint },
      theme,
    )
      ?.render(120)
      .join("\n");
    expect(rendered).toContain("[Background jobs]");
    expect(rendered).toContain("Background task finished.");
    expect(background.hasWork()).toBe(false);
    expect(handle.session.followUpMode).toBe("one-at-a-time");
    expect(errors).toEqual([]);
  } finally {
    await handle.dispose();
  }
});

it("delivers completions at settlement, after a busy tool has finished", async () => {
  const entered = deferred(),
    releaseTool = deferred();
  const { handle, fake, gates, background } = await setup([
    {
      name: "working",
      label: "Working",
      description: "Other work",
      parameters: Type.Object({}),
      async execute() {
        entered.resolve();
        await releaseTool.promise;
        return {
          content: [{ type: "text", text: "other work completed" }],
          details: {},
        };
      },
    },
  ]);
  const contexts: string[] = [];
  fake.setResponses([
    start("long"),
    start("second"),
    fauxAssistantMessage(fauxToolCall("working", {}), {
      stopReason: "toolUse",
    }),
    (ctx) => {
      contexts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage("My current work is finished.");
    },
    (ctx) => {
      contexts.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage("Handled background result.");
    },
  ]);
  let work: Promise<unknown> | undefined;
  try {
    work = handle.session.prompt("Research.");
    await entered.promise;
    for (const gate of gates) gate.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
    expect(fake.state.callCount).toBe(3);
    releaseTool.resolve();
    await work;
    expect(contexts).toHaveLength(2);
    expect(contexts[0]).not.toContain("Background task finished.");
    expect(contexts[1]!.match(/Background task finished\./g)).toHaveLength(2);
    expect(backgroundReceipts(handle.manager).size).toBe(2);
    expect(contexts[1]).not.toContain("[Background jobs]");
    expect(contexts[1]).toContain("other work completed");
    expect(contexts.join("\n")).not.toContain("final output for");
  } finally {
    releaseTool.resolve();
    await work;
    await handle.dispose();
  }
});

it("a get returning a final result consumes its notification", async () => {
  const { handle, fake, gates, background } = await setup();
  fake.setResponses([
    start("long"),
    (ctx) => {
      const result = ctx.messages.find(
        (message) => message.role === "toolResult",
      )!;
      const id = (result as { details?: { job: { job_id: string } } }).details!
        .job.job_id;
      gates[0]!.resolve();
      return fauxAssistantMessage(
        fauxToolCall("bash_job", { action: "get", job_id: id, wait: 1 }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Got the result."),
  ]);
  try {
    await handle.session.prompt("Run and wait.");
    expect(fake.state.callCount).toBe(3);
    expect(background.hasWork()).toBe(false);
    expect(
      handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "evoresearch-background-jobs",
        ),
    ).toHaveLength(0);
  } finally {
    await handle.dispose();
  }
});

it("rejects a null get wait and checks the status when wait is omitted", async () => {
  const { handle, fake, background } = await setup();
  let jobId = "";
  fake.setResponses([
    start("long"),
    (ctx) => {
      const result = ctx.messages.find((m) => m.role === "toolResult")!;
      jobId = (result as { details?: { job: { job_id: string } } }).details!.job
        .job_id;
      return fauxAssistantMessage(
        fauxToolCall("bash_job", { action: "get", job_id: jobId, wait: null }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((m) => m.role === "toolResult")
        .at(-1)!;
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("Omit it to check immediately"),
      });
      return fauxAssistantMessage(
        fauxToolCall("bash_job", { action: "get", job_id: jobId }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((m) => m.role === "toolResult")
        .at(-1)!;
      expect(result).toMatchObject({
        isError: false,
        details: { job: { job_id: jobId, status: "queued" } },
      });
      expect(background.activeCount()).toBe(1);
      return fauxAssistantMessage("The task is still active.");
    },
  ]);
  try {
    await handle.session.prompt("Check the running task.");
    expect(fake.state.callCount).toBe(4);
  } finally {
    await handle.dispose();
  }
});

it.each(["aborted", "error"] as const)(
  "does not wake an Agent after %s",
  async (stopReason) => {
    const { handle, fake, gates, background } = await setup();
    fake.setResponses([
      start("long"),
      fauxAssistantMessage("", { stopReason, errorMessage: "stopped" }),
    ]);
    try {
      await handle.session.prompt("Run work.");
      gates[0]!.resolve();
      await vi.waitFor(() => expect(background.activeCount()).toBe(0));
      await new Promise((done) => setTimeout(done, 300));
      expect(fake.state.callCount).toBe(2);
      expect(backgroundReceipts(handle.manager).size).toBe(0);
    } finally {
      await handle.dispose();
    }
  },
);

it("queries failed tasks successfully and treats stopping an already-finished task as a no-op", async () => {
  const { handle, fake } = await setup();
  let id = "";
  fake.setResponses([
    start("immediate-fail", 1),
    (ctx) => {
      const result = ctx.messages.find((m) => m.role === "toolResult")!;
      id = (result as unknown as { details: { job: { job_id: string } } })
        .details.job.job_id;
      return fauxAssistantMessage(
        fauxToolCall("bash_job", { action: "get", job_id: id }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((m) => m.role === "toolResult")
        .at(-1)!;
      expect(result).toMatchObject({
        isError: false,
        details: { job: { status: "failed" } },
      });
      expect(JSON.stringify(result)).toContain("Command: immediate-fail");
      expect(JSON.stringify(result)).toContain("Created:");
      return fauxAssistantMessage(
        fauxToolCall("bash_job", { action: "stop", job_id: id }),
        { stopReason: "toolUse" },
      );
    },
    (ctx) => {
      const result = ctx.messages
        .filter((m) => m.role === "toolResult")
        .at(-1)!;
      expect(result).toMatchObject({ isError: false });
      expect(JSON.stringify(result)).toContain("already finished");
      return fauxAssistantMessage("Task inspected.");
    },
  ]);
  try {
    await handle.session.prompt("Inspect the failed task.");
    expect(fake.state.callCount).toBe(4);
  } finally {
    await handle.dispose();
  }
});

it("records owner stop before the shared Supervisor guard kills background commands", async () => {
  const guard = new ProcessGuard();
  const owner = new AbortController();
  const { handle, fake, background } = await setup([], {
    guard,
    ownerSignal: owner.signal,
  });
  let log = "";
  fake.setResponses([
    fauxAssistantMessage(
      fauxToolCall("background_bash", {
        command: "echo ready; sleep 30",
        wait: 0,
      }),
      { stopReason: "toolUse" },
    ),
    (ctx) => {
      const result = ctx.messages.find((m) => m.role === "toolResult")!;
      log = (result as unknown as { details: { job: { log: string } } }).details
        .job.log;
      return fauxAssistantMessage("Waiting.");
    },
  ]);
  try {
    await handle.session.prompt("Start background work.");
    await vi.waitFor(() =>
      expect(readFileSync(log, "utf8")).toContain("ready"),
    );
    owner.abort(new Error("Research stopped by user."));
    await guard.close();
    await background.close();
    const record = JSON.parse(
      readFileSync(join(dirname(log), "job.json"), "utf8"),
    );
    expect(record).toMatchObject({
      status: "stopped",
      stop_reason: "Research stopped by user.",
    });
    expect(background.activeCount()).toBe(0);
    expect(fake.state.callCount).toBe(2);
  } finally {
    await background.close();
    await guard.close();
    await handle.dispose();
  }
});

it.each([
  { status: "succeeded", exitCode: 0 },
  { status: "failed", exitCode: 1 },
  { status: "timed_out", exitCode: 0, timeout: 0.05 },
])(
  "automatically delivers ordinary command $status without get",
  async ({ status, exitCode, timeout }) => {
    const { handle, fake, background, errors } = await setup();
    fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("background_bash", {
          command: `node -e "setTimeout(() => process.exit(${exitCode}), ${timeout ? 10000 : 100})"`,
          wait: 0,
          ...(timeout ? { timeout } : {}),
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Waiting for the completion notification."),
      (ctx) => {
        expect(JSON.stringify(ctx.messages)).toContain(
          "Background task finished.",
        );
        expect(JSON.stringify(ctx.messages)).toContain("Status: " + status);
        return fauxAssistantMessage("Handled the completed command.");
      },
    ]);
    try {
      await handle.session.prompt("Run a background command.");
      await vi.waitFor(() => expect(fake.state.callCount).toBe(3));
      await handle.session.waitForIdle();
      expect(background.hasWork()).toBe(false);
      expect(backgroundReceipts(handle.manager).size).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await background.close();
      await handle.dispose();
    }
  },
);

it("delivers a completion arriving after the inbox settlement check", async () => {
  let lateCompletion!: () => Promise<void>;
  let first = true;
  const { handle, fake, gates, background, errors } = await setup([], {}, [
    (pi) => {
      pi.on("agent_before_settle", async () => {
        if (!first) return;
        first = false;
        await lateCompletion();
      });
    },
  ]);
  lateCompletion = async () => {
    gates[0]!.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
  };
  fake.setResponses([
    start("late"),
    fauxAssistantMessage("Nothing else to do."),
    fauxAssistantMessage("Received the late completion."),
  ]);
  try {
    await handle.session.prompt("Start work.");
    await vi.waitFor(() => expect(fake.state.callCount).toBe(3));
    await handle.session.waitForIdle();
    expect(backgroundReceipts(handle.manager).size).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await background.close();
    await handle.dispose();
  }
});

it("keeps a deferred batch together when another extension wakes Pi first", async () => {
  const settling = deferred(),
    settled = deferred();
  let first = true;
  const { handle, fake, gates, background, delivery, errors } = await setup(
    [],
    {},
    [
      (pi) => {
        pi.on("agent_settled", async () => {
          if (!first) return;
          first = false;
          pi.sendMessage(
            { customType: "other", content: "Other extension", display: true },
            { triggerTurn: true },
          );
          settling.resolve();
          await settled.promise;
        });
      },
    ],
  );
  const contexts: string[] = [];
  fake.setResponses([
    start("first during settlement"),
    start("second during settlement"),
    fauxAssistantMessage("Waiting."),
    ...["Handled other.", "Handled both results."].map(
      (reply) => (ctx: { messages: unknown[] }) => {
        contexts.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage(reply);
      },
    ),
  ]);
  const work = handle.session.prompt("Start work.");
  try {
    await settling.promise;
    // Both jobs must be ready before the first wake can reserve a batch.
    // Releasing both gates together does not synchronize the disk writes.
    delivery.queued = true;
    for (const gate of gates) gate.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
    delivery.queued = false;
    // Allow the delivery retry to run while Pi still defers the wake.
    await new Promise((resolve) => setTimeout(resolve, 600));
    settled.resolve();
    await work;
    await vi.waitFor(() => expect(background.hasWork()).toBe(false));
    await handle.session.waitForIdle();
    expect(fake.state.callCount).toBe(5);
    expect(contexts[0]).toContain("Other extension");
    expect(contexts[0]).not.toContain("Background task finished.");
    expect(contexts[1]!.match(/Background task finished\./g)).toHaveLength(2);
    expect(
      handle.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "evoresearch-background-jobs",
        ),
    ).toHaveLength(2);
    expect(backgroundReceipts(handle.manager).size).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    settled.resolve();
    await work.catch(() => {});
    await handle.dispose();
  }
});

it("holds completion notices after a user aborts during Pi's settlement hook", async () => {
  const settling = deferred(),
    settled = deferred();
  const { handle, fake, gates, background } = await setup([], {}, [
    (pi) => {
      pi.on("agent_before_settle", async () => {
        settling.resolve();
        await settled.promise;
      });
    },
  ]);
  fake.setResponses([
    start("after abort"),
    fauxAssistantMessage("Waiting."),
    fauxAssistantMessage("Unexpected wake."),
  ]);
  const work = handle.session.prompt("Start work.");
  try {
    await settling.promise;
    const interrupted = handle.session.abort();
    settled.resolve();
    await interrupted;
    await work;
    gates[0]!.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fake.state.callCount).toBe(2);
    expect(backgroundReceipts(handle.manager).size).toBe(0);
  } finally {
    settled.resolve();
    await work.catch(() => {});
    await handle.dispose();
  }
});

it("holds notices while an earlier extension is handling an aborted settlement", async () => {
  const beforeSettlement = deferred(),
    finishTurn = deferred(),
    abortedSettlement = deferred(),
    finishSettlement = deferred();
  const { handle, fake, gates, background } = await setup(
    [],
    {},
    [
      (pi) => {
        pi.on("agent_before_settle", async () => {
          beforeSettlement.resolve();
          await finishTurn.promise;
        });
        pi.on("agent_settled", async (event) => {
          if (!event.aborted) return;
          abortedSettlement.resolve();
          await finishSettlement.promise;
        });
      },
    ],
    false,
  );
  fake.setResponses([
    start("during aborted settlement"),
    fauxAssistantMessage("Waiting."),
    fauxAssistantMessage("Reading the new request."),
    fauxAssistantMessage("Received pending completion."),
  ]);
  const work = handle.session.prompt("Start work.");
  try {
    await beforeSettlement.promise;
    const interrupted = handle.session.abort();
    finishTurn.resolve();
    await abortedSettlement.promise;
    gates[0]!.resolve();
    await vi.waitFor(() => expect(background.activeCount()).toBe(0));
    // Pi reports idle while dispatching this hook. A queued wake would run
    // after the hook returns, even though the preceding run was aborted.
    await new Promise((resolve) => setTimeout(resolve, 300));
    finishSettlement.resolve();
    await interrupted;
    await work;
    expect(fake.state.callCount).toBe(2);
    expect(backgroundReceipts(handle.manager).size).toBe(0);
    await handle.session.prompt("Continue the experiment.");
    expect(fake.state.callCount).toBe(4);
    expect(backgroundReceipts(handle.manager).size).toBe(1);
  } finally {
    finishTurn.resolve();
    finishSettlement.resolve();
    await work.catch(() => {});
    await handle.dispose();
  }
});

it("only schedules delivery retries while a completed result is undelivered", async () => {
  const { handle, fake, gates, background, delivery } = await setup();
  const timers = vi.spyOn(globalThis, "setTimeout");
  const retries = () =>
    timers.mock.calls.filter(([, delay]) => delay === 250).length;
  fake.setResponses([
    start("long"),
    fauxAssistantMessage("Waiting."),
    fauxAssistantMessage("Handled."),
  ]);
  try {
    await handle.session.prompt("Start work.");
    expect(retries()).toBe(0);
    delivery.queued = true;
    gates[0]!.resolve();
    await vi.waitFor(() => expect(retries()).toBeGreaterThan(0));
    delivery.queued = false;
    await vi.waitFor(() => expect(background.hasWork()).toBe(false));
    await handle.session.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterDelivery = retries();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(retries()).toBe(afterDelivery);
  } finally {
    timers.mockRestore();
    await background.close();
    await handle.dispose();
  }
});

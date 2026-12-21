import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  initTheme,
  ToolExecutionComponent,
  AssistantMessageComponent,
  CustomMessageComponent,
  UserMessageComponent,
  SkillInvocationMessageComponent,
  CompactionSummaryMessageComponent,
  BranchSummaryMessageComponent,
  type AgentSessionEvent,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { Text, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  ConversationView,
  type NativeEntry,
} from "../../src/ui/conversation.js";
import { panelPreferences } from "../../src/ui/preferences.js";

function tui() {
  return new TuiMainScreen({
    columns: 120,
    rows: 35,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  } as Terminal);
}
function render(view: ConversationView) {
  return view.components
    .flatMap((component) => component.render(110))
    .join("\n");
}
function event(view: ConversationView, value: unknown) {
  view.event(value as AgentSessionEvent);
}

describe("native incremental research conversation", () => {
  it.each([
    { truncated: true, output: "Saved tail", warnings: 1 },
    { truncated: false, output: "Complete output", warnings: 0 },
    {
      truncated: true,
      output: "\x1b[31m".repeat(11000) + "Short saved tail",
      warnings: 1,
    },
    {
      truncated: true,
      output: Array.from({ length: 2100 }, () => "A line").join("\n"),
      warnings: 1,
    },
  ])(
    "preserves saved shell truncation warnings ($warnings)",
    ({ truncated, output, warnings }) => {
      initTheme("dark", false);
      const view = new ConversationView(tui(), "/tmp");
      try {
        view.reset([
          {
            message: {
              role: "bashExecution",
              command: "echo test",
              output,
              exitCode: 0,
              cancelled: false,
              truncated,
              fullOutputPath: "/tmp/full-output.log",
            },
          },
        ]);
        const lines = stripVTControlCharacters(render(view));
        expect(
          lines.match(/Output truncated\. Full output:/g) ?? [],
        ).toHaveLength(warnings);
        if (warnings) expect(lines).toContain("/tmp/full-output.log");
      } finally {
        view.dispose();
      }
    },
  );

  it("applies viewing preferences to native messages and tool render contexts", () => {
    initTheme("dark", false);
    const renderCall = vi.fn(() => new Text("CALL", 0, 0));
    const renderResult = vi.fn(() => new Text("RESULT", 0, 0));
    const view = new ConversationView(
      tui(),
      "/tmp",
      {
        tool: () => ({ renderCall, renderResult }) as unknown as ToolDefinition,
      },
      false,
      panelPreferences({
        hideThinkingBlock: true,
        outputPad: 0,
        markdown: { codeBlockIndent: ">>> " },
        terminal: { showImages: false, imageWidthCells: 32 },
      }),
    );
    try {
      view.append({ role: "user", content: "HELLO" });
      view.append({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "PRIVATE THOUGHT" },
          { type: "text", text: "```text\nCODE BODY\n```" },
          { type: "toolCall", id: "call", name: "test", arguments: {} },
        ],
        stopReason: "toolUse",
      });
      event(view, {
        type: "tool_execution_end",
        toolCallId: "call",
        isError: false,
        durationMs: 321,
        result: { content: [] },
      });
      const lines = stripVTControlCharacters(render(view)).split("\n");
      expect(lines.find((line) => line.includes("HELLO"))).toMatch(/^HELLO/);
      expect(lines.join("\n")).not.toContain("PRIVATE THOUGHT");
      expect(lines.join("\n")).toContain(">>> CODE BODY");
      expect(renderCall).toHaveBeenLastCalledWith(
        {},
        expect.anything(),
        expect.objectContaining({ outputPad: 0, showImages: false }),
      );
      expect(renderResult).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          outputPad: 0,
          showImages: false,
          durationMs: 321,
        }),
      );
      view.setHideThinking(false);
      expect(render(view)).toContain("PRIVATE THOUGHT");
    } finally {
      view.dispose();
    }
  });

  it.each(["keep", "update", "remove"])(
    "updates the existing tool block with Pi's final message_end replacement (nested calls: %s)",
    async (nestedMode) => {
      initTheme("dark", false);
      const root = mkdtempSync(join(tmpdir(), "evo-native-tool-result-"));
      const fake = fauxProvider({
        provider: "faux",
        models: [{ id: "test", contextWindow: 32768, maxTokens: 1024 }],
        tokensPerSecond: Infinity,
      });
      fake.setResponses([
        fauxAssistantMessage(fauxToolCall("read_result", {}, { id: "result" })),
        fauxAssistantMessage("Done"),
      ]);
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        authPath: join(root, "auth.json"),
        refreshOnCreate: false,
      });
      runtime.registerNativeProvider(fake.provider);
      const settings = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const loader = new DefaultResourceLoader({
        cwd: root,
        agentDir: root,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          (pi) => {
            pi.registerTool({
              name: "read_result",
              label: "Read result",
              description: "Read the test result",
              parameters: Type.Object({}),
              execute: async (_id, _args, _signal, _update, ctx) => {
                await ctx.executeTool("child", {});
                return {
                  content: [{ type: "text", text: "Original output" }],
                  details: {},
                };
              },
            });
            pi.registerTool({
              name: "child",
              label: "Child",
              description: "Read part of the test result",
              parameters: Type.Object({}),
              execute: async () => ({ content: [], details: {} }),
            });
            pi.on("message_end", (event) => {
              if (event.message.role === "toolResult") {
                const { nestedCalls, ...message } = event.message;
                return {
                  message: {
                    ...message,
                    ...(nestedMode === "remove"
                      ? {}
                      : {
                          nestedCalls:
                            nestedMode === "update" && nestedCalls
                              ? {
                                  ...nestedCalls,
                                  calls: nestedCalls.calls.map((call) => ({
                                    ...call,
                                    name: "redacted_child",
                                  })),
                                }
                              : nestedCalls,
                        }),
                    content: [{ type: "text", text: "Canonical output" }],
                    details: { corrected: true },
                    isError: true,
                  },
                };
              }
            });
          },
        ],
      });
      await loader.reload();
      const manager = SessionManager.inMemory(root);
      const { session } = await createAgentSession({
        cwd: root,
        agentDir: root,
        modelRuntime: runtime,
        model: fake.getModel(),
        settingsManager: settings,
        resourceLoader: loader,
        sessionManager: manager,
        noTools: "builtin",
      });
      const live = new ConversationView(tui(), root);
      const saved = new ConversationView(tui(), root);
      const renderedAtEnd: string[] = [];
      const renderedAtStart: string[] = [];
      const unsubscribe = session.subscribe((event) => {
        live.event(event);
        if (event.type === "tool_execution_end")
          renderedAtEnd.push(render(live));
        if (
          event.type === "message_start" &&
          event.message.role === "toolResult"
        )
          renderedAtStart.push(render(live));
      });
      live.setExpanded(true);
      saved.setExpanded(true);
      try {
        await session.bindExtensions({});
        await session.prompt("Read the result");
        expect(renderedAtEnd.join("\n")).toContain("Original output");
        expect(renderedAtStart.join("\n")).toContain("Nested calls (1)");
        expect(render(live)).toContain("Canonical output");
        expect(render(live)).not.toContain("Original output");
        if (nestedMode === "remove")
          expect(render(live)).not.toContain("Nested calls");
        else expect(render(live)).toContain("Nested calls (1)");
        if (nestedMode === "update")
          expect(render(live)).toContain("redacted_child");
        expect(
          live.components.filter((c) => c instanceof ToolExecutionComponent),
        ).toHaveLength(1);
        saved.reset(manager.getBranch() as unknown as NativeEntry[]);
        expect(render(live)).toBe(render(saved));
      } finally {
        unsubscribe();
        await session.abort();
        session.dispose();
        live.dispose();
        saved.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    "updates an orphan tool result without adding duplicate blocks (nested calls: %s)",
    (withNested) => {
      initTheme("dark", false);
      const view = new ConversationView(tui(), "/tmp");
      const result = {
        role: "toolResult",
        toolCallId: "orphan",
        toolName: "missing_call",
        content: [{ type: "text", text: "Original output" }],
      };
      try {
        view.setExpanded(true);
        view.append(result);
        const nestedCalls = withNested
          ? {
              complete: true,
              calls: [{ id: "child", name: "child", status: "ok" }],
            }
          : undefined;
        event(view, {
          type: "message_start",
          message: { ...result, nestedCalls },
        });
        event(view, {
          type: "message_end",
          message: {
            ...result,
            nestedCalls,
            content: [{ type: "text", text: "Canonical output" }],
          },
        });
        expect(view.components).toHaveLength(withNested ? 2 : 1);
        expect(render(view)).toContain("Canonical output");
        expect(render(view)).not.toContain("Original output");
        expect(render(view).match(/Canonical output/g)).toHaveLength(1);
      } finally {
        view.dispose();
      }
    },
  );

  it.each(["live", "saved"])(
    "passes recorded tool duration to the native renderer (%s)",
    (mode) => {
      initTheme("dark", false);
      const definition: ToolDefinition = {
        name: "timed",
        label: "Timed",
        description: "Show the recorded execution duration.",
        parameters: Type.Object({}),
        execute: async () => ({ content: [], details: {} }),
        renderResult: (_result, _options, _theme, context) =>
          new Text(`Duration: ${context.durationMs}`, 0, 0),
      };
      const view = new ConversationView(tui(), "/tmp", {
        tool: () => definition,
      });
      const assistant = fauxAssistantMessage(
        fauxToolCall("timed", {}, { id: "timed-call" }),
      );
      const result = {
        role: "toolResult",
        toolCallId: "timed-call",
        toolName: "timed",
        content: [{ type: "text", text: "Done" }],
        isError: false,
        durationMs: 1250,
      };
      try {
        view.append(assistant as unknown as Record<string, unknown>);
        if (mode === "live") {
          event(view, {
            type: "tool_execution_end",
            toolCallId: "timed-call",
            toolName: "timed",
            result: { content: result.content },
            isError: false,
            durationMs: 1250,
          });
        } else view.append(result);
        expect(render(view)).toContain("Duration: 1250");
      } finally {
        view.dispose();
      }
    },
  );

  it("keeps nested events inside their parent and renders the same bounded record on replay", () => {
    initTheme("dark", false);
    const view = new ConversationView(tui(), "/tmp");
    const call = fauxAssistantMessage([
      fauxToolCall("wrapper", {}, { id: "outer" }),
    ]);
    const message = {
      role: "toolResult",
      toolCallId: "outer",
      toolName: "wrapper",
      content: [{ type: "text", text: "Parent output" }],
      isError: false,
      nestedCalls: {
        complete: false,
        calls: [
          {
            id: "outer/1",
            name: "read",
            arguments: { path: "model.py" },
            status: "ok",
          },
          {
            id: "outer/2",
            name: "write",
            argumentsBytes: 9000,
            status: "error",
            error: "Blocked",
          },
          { id: "outer/3", name: "bash", status: "unfinished" },
        ],
      },
    };
    try {
      view.append(call as unknown as Record<string, unknown>);
      event(view, {
        type: "tool_execution_start",
        toolCallId: "outer/1",
        parentToolCallId: "outer",
        toolName: "read",
        args: { path: "model.py" },
      });
      event(view, {
        type: "tool_execution_update",
        toolCallId: "outer/1",
        parentToolCallId: "outer",
        partialResult: {
          content: [{ type: "text", text: "unrecorded child output" }],
        },
      });
      event(view, {
        type: "tool_execution_end",
        toolCallId: "outer/1",
        parentToolCallId: "outer",
        result: { content: [] },
        isError: false,
      });
      expect(
        view.components.filter(
          (component) => component instanceof ToolExecutionComponent,
        ),
      ).toHaveLength(1);
      event(view, {
        type: "tool_execution_end",
        toolCallId: "outer",
        result: { content: message.content },
        isError: false,
      });
      event(view, { type: "message_start", message });
      event(view, { type: "message_end", message });
      view.setExpanded(true);
      const live = render(view);
      expect(live).toContain("Nested calls (3)");
      expect(live).toContain("read  ok");
      expect(live).toContain("Arguments omitted (9000 bytes)");
      expect(live).toContain("record is incomplete");
      expect(live).not.toContain("unrecorded child output");
      view.reset([
        { message: call as unknown as Record<string, unknown> },
        { message },
      ]);
      expect(render(view)).toBe(live);
      // A context edit/page boundary may leave only the parent result.
      view.reset([{ message }]);
      expect(render(view)).toContain("Parent output");
      expect(render(view)).toContain("Nested calls (3)");
    } finally {
      view.dispose();
    }
  });
  it.each([false, true])(
    "applies native entry visibility to live appended entries (context=%s)",
    (showHidden) => {
      initTheme("dark", false);
      const view = new ConversationView(tui(), "/tmp", {}, showHidden);
      const entries = [
        { type: "custom", customType: "receipt", data: { id: "job-1" } },
        {
          type: "custom_message",
          customType: "background-result",
          content: "Background job completed",
          display: true,
          timestamp: new Date().toISOString(),
        },
        {
          type: "custom_message",
          customType: "context-only",
          content: "Hidden context note",
          display: false,
          timestamp: new Date().toISOString(),
        },
      ];
      try {
        for (const entry of entries)
          event(view, { type: "entry_appended", entry });
        expect(view.components).toHaveLength(showHidden ? 2 : 1);
        const live = render(view);
        expect(live).toContain("Background job completed");
        expect(live.includes("Hidden context note")).toBe(showHidden);
        view.reset(entries);
        expect(render(view)).toBe(live);
      } finally {
        view.dispose();
      }
    },
  );

  it("renders remote tool calls and results without loading plugin code into the viewer", () => {
    initTheme("dark", false);
    const view = new ConversationView(tui(), "/tmp");
    try {
      const call = fauxAssistantMessage([
        fauxToolCall(
          "external_tool",
          { query: "a remote query" },
          { id: "remote-call" },
        ),
      ]);
      view.reset([]);
      view.restoreStreaming(call, new Set(["remote-call"]));
      event(view, { type: "message_end", message: call });
      event(view, {
        type: "tool_execution_end",
        toolCallId: "remote-call",
        isError: false,
        result: { content: [{ type: "text", text: "remote result" }] },
      });
      expect(render(view)).toContain("a remote query");
      expect(render(view)).toContain("remote result");
      expect(
        view.components.filter(
          (component) => component instanceof AssistantMessageComponent,
        ),
      ).toHaveLength(1);
      expect(
        view.components.filter(
          (component) => component instanceof ToolExecutionComponent,
        ),
      ).toHaveLength(1);
    } finally {
      view.dispose();
    }
  });
  it.each([true, false])(
    "shows arguments and native result previews without custom hooks (local definition=%s)",
    (hasDefinition) => {
      initTheme("dark", false);
      const view = new ConversationView(tui(), "/tmp", {
        tool: () =>
          hasDefinition
            ? ({ name: "bash_job", label: "Background job" } as ToolDefinition)
            : undefined,
      });
      try {
        event(view, {
          type: "tool_execution_start",
          toolName: "bash_job",
          toolCallId: "job-call",
          args: { action: "get", job_id: "job-42", wait: 0 },
        });
        const text = render(view);
        expect(text).toContain("bash_job");
        expect(text).toContain('action="get"');
        expect(text).toContain('job_id="job-42"');
        expect(text).toContain("wait=0");
        event(view, {
          type: "tool_execution_end",
          toolCallId: "job-call",
          isError: false,
          result: {
            content: [
              {
                type: "text",
                text: Array.from(
                  { length: 30 },
                  (_, i) => "OUTPUT_LINE_" + i,
                ).join("\n"),
              },
            ],
          },
        });
        expect(render(view)).not.toContain("OUTPUT_LINE_29");
        view.setExpanded(true);
        expect(render(view)).toContain("OUTPUT_LINE_29");
      } finally {
        view.dispose();
      }
    },
  );

  it("keeps assistant/tool instances while partial tool output arrives, then finishes the same tool", () => {
    initTheme("dark", false);
    const result = vi.fn(
      (value, options) =>
        new Text(
          (options.isPartial ? "PARTIAL " : "FINAL ") + value.content[0].text,
          0,
          0,
        ),
    );
    const definition = {
      name: "progress",
      label: "Progress",
      renderCall: () => new Text("PLUGIN CALL", 0, 0),
      renderResult: result,
    } as unknown as ToolDefinition;
    const view = new ConversationView(tui(), "/tmp", {
      tool: () => definition,
    });
    try {
      const first = fauxAssistantMessage([
        fauxToolCall("progress", { step: 1 }, { id: "t-1" }),
      ]);
      event(view, { type: "message_start", message: first });
      const assistant = view.components.find(
        (component) => component instanceof AssistantMessageComponent,
      );
      const tool = view.components.find(
        (component) => component instanceof ToolExecutionComponent,
      );
      event(view, {
        type: "message_update",
        message: fauxAssistantMessage([
          fauxToolCall("progress", { step: 2 }, { id: "t-1" }),
        ]),
      });
      expect(
        view.components.filter(
          (component) => component instanceof AssistantMessageComponent,
        ),
      ).toEqual([assistant]);
      expect(
        view.components.filter(
          (component) => component instanceof ToolExecutionComponent,
        ),
      ).toEqual([tool]);
      event(view, { type: "message_end", message: first });
      event(view, {
        type: "tool_execution_start",
        toolName: "progress",
        toolCallId: "t-1",
        args: { step: 2 },
      });
      event(view, {
        type: "tool_execution_update",
        toolName: "progress",
        toolCallId: "t-1",
        partialResult: { content: [{ type: "text", text: "epoch 4" }] },
      });
      expect(render(view)).toContain("PARTIAL epoch 4");
      event(view, {
        type: "tool_execution_end",
        toolName: "progress",
        toolCallId: "t-1",
        isError: false,
        result: { content: [{ type: "text", text: "trained" }] },
      });
      expect(render(view)).toContain("FINAL trained");
      const finals = result.mock.calls.filter(
        ([, options]) => !options.isPartial,
      ).length;
      event(view, {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "t-1",
          toolName: "progress",
          content: [{ type: "text", text: "trained" }],
          isError: false,
        },
      });
      render(view);
      expect(
        result.mock.calls.filter(([, options]) => !options.isPartial),
      ).toHaveLength(finals);
      expect(
        view.components.filter(
          (component) => component instanceof ToolExecutionComponent,
        ),
      ).toEqual([tool]);
    } finally {
      view.dispose();
    }
  });
  it("marks unexecuted calls as failed when a streamed assistant is aborted", () => {
    initTheme("dark", false);
    const view = new ConversationView(tui(), "/tmp");
    try {
      const message = {
        ...fauxAssistantMessage([
          fauxToolCall("bash", { command: "sleep 9" }, { id: "aborted" }),
        ]),
        stopReason: "aborted",
      };
      event(view, { type: "message_start", message });
      event(view, { type: "message_end", message });
      expect(render(view)).toContain("Operation aborted");
      view.reset([{ message: message as unknown as Record<string, unknown> }]);
      expect(render(view)).toContain("Operation aborted");
    } finally {
      view.dispose();
    }
  });
  it("restores an in-flight assistant from public Agent state before subscribing to updates", () => {
    initTheme("dark", false);
    const view = new ConversationView(tui(), "/tmp");
    try {
      view.reset([{ message: { role: "user", content: "Already submitted" } }]);
      view.restoreStreaming(fauxAssistantMessage("Partial answer"), new Set());
      const component = view.components[1];
      expect(render(view)).toContain("Partial answer");
      event(view, {
        type: "message_update",
        message: fauxAssistantMessage("Complete answer"),
      });
      event(view, {
        type: "message_end",
        message: fauxAssistantMessage("Complete answer"),
      });
      expect(view.components).toHaveLength(2);
      expect(view.components[1]).toBe(component);
      expect(render(view)).toContain("Complete answer");
    } finally {
      view.dispose();
    }
  });
  it.each([
    ["background_bash.completion", "Background jobs"],
    ["evoresearch-background-jobs", "Background jobs"],
    ["subagent.message", "Agent message"],
    ["subagent.completion", "Subagent result"],
    ["evoresearch.inbox", "Research update"],
  ])("renders the display title for %s", (customType, title) => {
    initTheme("dark", false);
    const view = new ConversationView(tui(), "/tmp");
    try {
      view.reset([
        {
          type: "custom_message",
          customType,
          content: "Background tasks finished (1).",
          display: true,
          timestamp: new Date().toISOString(),
        },
      ]);
      const text = stripVTControlCharacters(
        view.components
          .flatMap((component) => component.render(100))
          .join("\n"),
      );
      expect(text).toContain("[" + title + "]");
      expect(text).toContain("Background tasks finished (1).");
      expect(text).not.toContain(customType);
    } finally {
      view.dispose();
    }
  });

  it("renders native user/skill/custom/summary types and respects hidden custom messages and markdown transformers", () => {
    initTheme("dark", false);
    const custom = vi.fn(() => new Text("CUSTOM PLUGIN MESSAGE", 0, 0));
    const transform = vi.fn((text: string) =>
      text.replace("original", "transformed"),
    );
    const view = new ConversationView(tui(), "/tmp", {
      message: () => custom,
      markdown: () => [transform],
    });
    try {
      view.reset([
        { message: { role: "user", content: "original user" } },
        {
          message: fauxAssistantMessage(
            "original assistant",
          ) as unknown as Record<string, unknown>,
        },
        {
          message: {
            role: "custom",
            customType: "plugin",
            display: false,
            content: "HIDDEN",
          },
        },
        {
          type: "custom_message",
          customType: "plugin",
          display: true,
          content: "shown",
          timestamp: new Date().toISOString(),
        },
        {
          message: {
            role: "user",
            content:
              '<skill name="paper" location="/tmp/SKILL.md">\nRead source\n</skill>\n\nQuestion',
          },
        },
        {
          type: "compaction",
          summary: "OLDER SUMMARY",
          tokensBefore: 1000,
          timestamp: new Date().toISOString(),
        },
        {
          type: "branch_summary",
          summary: "BRANCH SUMMARY",
          fromId: "parent",
          timestamp: new Date().toISOString(),
        },
      ]);
      expect(
        view.components.some(
          (component) => component instanceof UserMessageComponent,
        ),
      ).toBe(true);
      expect(
        view.components.filter(
          (component) => component instanceof CustomMessageComponent,
        ),
      ).toHaveLength(1);
      expect(
        view.components.some(
          (component) => component instanceof SkillInvocationMessageComponent,
        ),
      ).toBe(true);
      expect(
        view.components.some(
          (component) => component instanceof CompactionSummaryMessageComponent,
        ),
      ).toBe(true);
      expect(
        view.components.some(
          (component) => component instanceof BranchSummaryMessageComponent,
        ),
      ).toBe(true);
      expect(render(view)).toContain("transformed user");
      expect(render(view)).toContain("transformed assistant");
      expect(render(view)).toContain("CUSTOM PLUGIN MESSAGE");
      expect(render(view)).not.toContain("HIDDEN");
      view.setExpanded(true);
      expect(render(view)).toContain("OLDER SUMMARY");
      expect(render(view)).toContain("BRANCH SUMMARY");
      expect(custom).toHaveBeenCalled();
      expect(transform).toHaveBeenCalled();
    } finally {
      view.dispose();
    }
  });
});

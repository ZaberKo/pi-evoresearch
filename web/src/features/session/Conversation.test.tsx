import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Conversation, ToolDetails } from "./Conversation";
import {
  conversationItems,
  contentBlocks,
  type ToolItem,
} from "./session-content";

const message = (id: string, role: string, fields: object) => ({
  id,
  type: "message",
  message: { role, ...fields },
});
const call = (id: string, name = "bash_job") => ({
  type: "toolCall",
  id,
  name,
  arguments: { action: "get", job_id: id, wait: null },
});
const result = (id: string, text: string, isError = false) =>
  message("result-" + id, "toolResult", {
    toolCallId: id,
    toolName: "bash_job",
    content: [{ type: "text", text }],
    isError,
  });

describe("structured session presentation", () => {
  it("shows user inputs verbatim, including Markdown and XML, while assistants still render Markdown", () => {
    const text =
      "# Task\n\n**literal**\n```xml\n<worker_task>\n  &lt;quoted&gt;\n</worker_task>\n```";
    const html = renderToStaticMarkup(
      <Conversation
        entries={[
          message("initial", "user", { content: text }),
          message("reply", "assistant", { content: "**Rendered reply**" }),
        ]}
      />,
    );
    expect(html).toContain('class="session-entry user"');
    expect(html).toContain('class="session-user-text"');
    expect(html).toContain(
      "# Task\n\n**literal**\n```xml\n&lt;worker_task&gt;\n  &amp;lt;quoted&amp;gt;",
    );
    expect(html).not.toContain("<h1>");
    expect(html).not.toContain("<strong>literal</strong>");
    expect(html).toContain("<strong>Rendered reply</strong>");
    expect(html).not.toContain("evoresearch-task");
  });
  it("keeps native nested call records under the parent, including omissions and errors", () => {
    const entries = [
      message("assistant", "assistant", {
        content: [call("outer", "wrapper")],
      }),
      message("result", "toolResult", {
        toolCallId: "outer",
        content: [],
        isError: false,
        nestedCalls: {
          complete: false,
          calls: [
            {
              id: "outer/1",
              name: "write",
              status: "error",
              argumentsBytes: 9000,
              error: "Blocked",
            },
          ],
        },
      }),
    ];
    const items = conversationItems(entries);
    expect(items).toHaveLength(1);
    const html = renderToStaticMarkup(
      <ToolDetails tool={items[0] as ToolItem} />,
    );
    expect(html).toContain("Nested tool calls");
    expect(html).toContain("write");
    expect(html).toContain("Blocked");
    expect(html).toContain("9000");
    expect(html).toContain("record is incomplete");
  });
  it("preserves block order and pairs parallel calls by ID even when results arrive in reverse order", () => {
    const entries = [
      message("assistant", "assistant", {
        content: [
          { type: "thinking", thinking: "Inspect the jobs." },
          { type: "text", text: "**Checking** both jobs." },
          call("a"),
          { type: "text", text: "Second check." },
          call("b"),
        ],
      }),
      result("b", "B failed", true),
      result("a", "A is running"),
    ];
    const items = conversationItems(entries);
    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "tool",
      "message",
      "tool",
    ]);
    expect(items[1]).toMatchObject({
      name: "bash_job",
      input: { wait: null },
      result: { isError: false, blocks: [{ text: "A is running" }] },
    });
    expect(items[3]).toMatchObject({
      result: { isError: true, blocks: [{ text: "B failed" }] },
    });
    const html = renderToStaticMarkup(<Conversation entries={entries} />);
    expect(html).toContain("<strong>Checking</strong>");
    expect(html).toMatch(/<details class="session-thinking[ "]/);
    expect(html.match(/class="session-tool /g)).toHaveLength(2);
    expect(html).not.toContain("A is running");
    expect(
      renderToStaticMarkup(<ToolDetails tool={items[1] as ToolItem} />),
    ).toContain("A is running");
    expect(html).toContain("Returned");
    expect(html).toContain("Error");
    expect(html).not.toContain("Completed");
  });

  it("retains orphan results and reattaches them after loading an earlier page", () => {
    const output = result("a", "Saved output");
    expect(conversationItems([output])[0]).toMatchObject({
      kind: "tool",
      hasCall: false,
    });
    const paired = conversationItems([
      message("a", "assistant", { content: [call("a")] }),
      output,
    ]);
    expect(paired).toHaveLength(1);
    expect(paired[0]).toMatchObject({
      hasCall: true,
      result: { blocks: [{ text: "Saved output" }] },
    });
    const missing = renderToStaticMarkup(
      <Conversation
        entries={[message("a", "assistant", { content: [call("a")] })]}
      />,
    );
    expect(missing).toContain("No recorded result");
    expect(missing).not.toContain(">Running<");
  });

  it("shows full typed arguments and structured results for arbitrary plugin tools without HTML execution", () => {
    const entries = [
      message("call", "assistant", {
        content: [
          {
            type: "toolCall",
            id: "plugin",
            name: "external_tool",
            arguments: {
              markdown: "line 1\nline 2",
              actualNull: null,
              stringNull: "null",
              nested: { enabled: false },
            },
          },
        ],
      }),
      message("output", "toolResult", {
        toolCallId: "plugin",
        isError: false,
        content: [
          {
            type: "text",
            text: "<script>alert(1)</script>\n**literal log**",
          },
        ],
        details: { job_id: "123", status: "running" },
      }),
      message("response", "assistant", {
        content: [
          {
            type: "text",
            text: "<script>alert(2)</script>\n\n[unsafe](javascript:alert(1))",
          },
        ],
      }),
    ];
    const html = renderToStaticMarkup(<Conversation entries={entries} />);
    const tool = conversationItems(entries).find(
      (item) => item.kind === "tool",
    )!;
    const details = renderToStaticMarkup(<ToolDetails tool={tool} />);
    expect(html).toContain("external_tool");
    expect(details).toContain("actualNull&quot;: null");
    expect(details).toContain("stringNull&quot;: &quot;null&quot;");
    expect(details).toContain("Structured result details");
    expect(details).toContain("**literal log**");
    expect(details).not.toContain("<script>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
  });

  it.each([
    ["subagent.message", "Agent message"],
    ["subagent.completion", "Subagent result"],
    ["evoresearch.inbox", "Research update"],
  ])("labels %s in recorded sessions", (customType, label) => {
    expect(
      conversationItems([
        { type: "custom_message", customType, content: "Result" },
      ])[0],
    ).toMatchObject({ role: "notification", label });
  });

  it.each(["background_bash.completion", "evoresearch-background-jobs"])(
    "keeps %s, compaction, images, unknown blocks and failed assistant responses distinguishable",
    (customType) => {
      const html = renderToStaticMarkup(
        <Conversation
          entries={[
            {
              type: "custom_message",
              id: "n",
              customType: "evoresearch-inbox",
              content: "Worker finished\nBranch: **literal**",
            },
            {
              type: "custom_message",
              id: "jobs",
              customType,
              content: "Background tasks finished (1).\nExit code: 0",
            },
            { type: "compaction", id: "c", summary: "Previous decisions" },
            message("error", "assistant", {
              content: [],
              stopReason: "error",
              errorMessage: "Provider unavailable",
            }),
            message("user", "user", {
              content: [
                { type: "image", mimeType: "image/png", data: "AAAA" },
                { type: "unknownType", value: "New content" },
              ],
            }),
          ]}
        />,
      );
      expect(html).toContain('class="session-entry notification"');
      expect(html).toContain("Background jobs");
      expect(html).toContain("Background tasks finished (1).\nExit code: 0");
      expect(html).toContain("Worker finished\nBranch: **literal**");
      expect(html.match(/class="session-user-text"/g)).toHaveLength(2);
      expect(html).not.toContain(customType);
      expect(html).toContain("Compaction summary");
      expect(html).toContain("Provider unavailable");
      expect(html).toContain("data:image/png;base64,AAAA");
      expect(html).toContain("New content");
      expect(
        contentBlocks({
          type: "image",
          mimeType: "image/svg+xml",
          data: "AAAA",
        })[0],
      ).not.toHaveProperty("source", expect.any(String));
      expect(
        conversationItems([{ type: "model_change", modelId: "test" }]),
      ).toEqual([]);
    },
  );

  it("shows user shell execution instead of silently dropping its output", () => {
    expect(
      conversationItems([
        message("shell", "bashExecution", {
          command: "pwd",
          output: "interrupted",
          cancelled: true,
          exitCode: undefined,
        }),
      ])[0],
    ).toMatchObject({
      name: "User shell command",
      result: { isError: true, blocks: [{ text: "interrupted" }] },
    });
  });
});

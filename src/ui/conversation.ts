import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  CustomMessageComponent,
  SkillInvocationMessageComponent,
  CompactionSummaryMessageComponent,
  BranchSummaryMessageComponent,
  BashExecutionComponent,
  getMarkdownTheme,
  parseSkillBlock,
  sessionEntryToContextMessages,
  type AgentSessionEvent,
  type ToolDefinition,
  type SessionEntry,
  type MarkdownTransformer,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component, type TUI } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";

export type NativeEntry = {
  id?: string;
  type?: string;
  summary?: string;
  content?: unknown;
  message?: Record<string, unknown>;
  [key: string]: unknown;
};
type Message = Record<string, unknown>;
type DisposableComponent = Component & {
  dispose?(): void;
  setExpanded?(expanded: boolean): void;
  setHideThinkingBlock?(hide: boolean): void;
};

/** Keep a tool result with the assistant call that owns it at the page boundary. */
export function recentConversationEntries(
  entries: NativeEntry[],
  limit: number,
) {
  let start = Math.max(0, entries.length - limit);
  const first = entries.slice(start).find((entry) => entry.message)?.message;
  if (first?.role === "toolResult") {
    for (let index = start - 1; index >= 0; index--) {
      if (entries[index]?.message?.role === "assistant") {
        start = index;
        break;
      }
    }
  }
  return { entries: entries.slice(start), earlier: start };
}

export interface ConversationSources {
  tool?(name: string): ToolDefinition | undefined;
  message?(customType: string): MessageRenderer | undefined;
  markdown?(): MarkdownTransformer[];
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part
        ? String(part.text)
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

/** Each tool/message keeps its native component for the full streamed lifetime. */
export class ConversationView {
  readonly components: DisposableComponent[] = [];
  private tools = new Map<string, ToolExecutionComponent>();
  private streaming: AssistantMessageComponent | undefined;
  private expanded = false;
  private hideThinking = false;
  private completedTools = new Set<string>();
  constructor(
    private tui: TUI,
    private cwd: string,
    private sources: ConversationSources = {},
    private showHidden = false,
  ) {}

  reset(entries: NativeEntry[]) {
    this.dispose();
    for (const entry of entries) {
      if (entry.message) this.append(entry.message);
      else if (entry.type) {
        for (const message of sessionEntryToContextMessages(
          entry as unknown as SessionEntry,
        ))
          this.append(message as unknown as Message);
      }
    }
  }
  restoreStreaming(
    message: AssistantMessage | undefined,
    pendingToolCalls: ReadonlySet<string>,
  ) {
    if (message) this.assistant(message as unknown as Message, true);
    for (const id of pendingToolCalls)
      this.tools.get(id)?.markExecutionStarted();
  }
  private add(component: DisposableComponent) {
    component.setExpanded?.(this.expanded);
    component.setHideThinkingBlock?.(this.hideThinking);
    this.components.push(component);
  }
  private ensureTool(
    id: string,
    name: string,
    args: unknown,
  ): ToolExecutionComponent {
    let component = this.tools.get(id);
    if (!component) {
      const definition = this.sources.tool?.(name);
      // Pi's custom-call fallback shows only the name. Add argument rendering
      // while retaining its native result preview and expand/collapse behavior.
      const renderer = !definition?.renderCall
        ? ({
            ...definition,
            renderCall: (args, theme, context) => {
              const lines = (JSON.stringify(args, null, 2) ?? "{}").split("\n");
              const visible = context?.expanded ? lines : lines.slice(0, 8);
              return new Text(
                theme.fg("toolTitle", theme.bold(name)) +
                  "\n" +
                  theme.fg("toolOutput", visible.join("\n")) +
                  (visible.length < lines.length
                    ? theme.fg("muted", "\n… expand tools to see all arguments")
                    : ""),
                0,
                0,
              );
            },
          } satisfies Pick<
            ToolDefinition,
            "renderCall" | "renderResult" | "renderShell"
          >)
        : definition;
      component = new ToolExecutionComponent(
        name,
        id,
        args,
        {},
        renderer,
        this.tui,
        this.cwd,
      );
      this.tools.set(id, component);
      this.add(component);
    } else component.updateArgs(args);
    return component;
  }
  private assistant(message: Message, streaming: boolean) {
    let component = streaming ? this.streaming : undefined;
    if (!component) {
      component = new AssistantMessageComponent(
        undefined,
        false,
        getMarkdownTheme(),
        undefined,
        undefined,
        this.sources.markdown?.(),
      );
      this.add(component);
      if (streaming) this.streaming = component;
    }
    component.updateContent(message as unknown as AssistantMessage, streaming);
    if (Array.isArray(message.content))
      for (const part of message.content) {
        if (
          !part ||
          typeof part !== "object" ||
          part.type !== "toolCall" ||
          !part.id ||
          !part.name
        )
          continue;
        const tool = this.ensureTool(
          String(part.id),
          String(part.name),
          part.arguments,
        );
        if (!streaming) {
          tool.setArgsComplete();
          this.finishUnexecutedTool(message, String(part.id));
        }
      }
  }
  private finishUnexecutedTool(message: Message, id: string) {
    if (message.stopReason === "aborted" || message.stopReason === "error")
      this.result({
        toolCallId: id,
        isError: true,
        content: [
          {
            type: "text",
            text:
              message.stopReason === "aborted"
                ? "Operation aborted"
                : String(message.errorMessage ?? "Error"),
          },
        ],
      });
  }
  private result(message: Message, partial = false) {
    const id = String(message.toolCallId);
    if (this.completedTools.has(id)) return;
    if (!partial) this.completedTools.add(id);
    const tool = this.tools.get(id);
    if (tool && Array.isArray(message.content)) {
      tool.markExecutionStarted();
      tool.updateResult(
        {
          content: message.content,
          details: message.details,
          isError: message.isError === true,
        },
        partial,
      );
    } else if (!partial)
      this.add(new Text("Tool result\n" + textContent(message.content), 0, 0));
  }
  append(message: Message) {
    switch (message.role) {
      case "assistant":
        this.assistant(message, false);
        break;
      case "toolResult":
        this.result(message);
        break;
      case "user": {
        const text = textContent(message.content);
        const skill = parseSkillBlock(text);
        if (skill) {
          this.add(
            new SkillInvocationMessageComponent(skill, getMarkdownTheme()),
          );
          if (skill.userMessage)
            this.add(
              new UserMessageComponent(
                skill.userMessage,
                getMarkdownTheme(),
                undefined,
                this.sources.markdown?.(),
              ),
            );
        } else if (text)
          this.add(
            new UserMessageComponent(
              text,
              getMarkdownTheme(),
              undefined,
              this.sources.markdown?.(),
            ),
          );
        break;
      }
      case "custom":
        if (message.display || this.showHidden)
          this.add(
            new CustomMessageComponent(
              message as unknown as ConstructorParameters<
                typeof CustomMessageComponent
              >[0],
              this.sources.message?.(String(message.customType)),
              getMarkdownTheme(),
            ),
          );
        break;
      case "compactionSummary":
        this.add(
          new CompactionSummaryMessageComponent(
            message as unknown as ConstructorParameters<
              typeof CompactionSummaryMessageComponent
            >[0],
            getMarkdownTheme(),
          ),
        );
        break;
      case "branchSummary":
        this.add(
          new BranchSummaryMessageComponent(
            message as unknown as ConstructorParameters<
              typeof BranchSummaryMessageComponent
            >[0],
            getMarkdownTheme(),
          ),
        );
        break;
      case "bashExecution": {
        const component = new BashExecutionComponent(
          String(message.command ?? ""),
          this.tui,
          message.excludeFromContext === true,
        );
        if (message.output) component.appendOutput(String(message.output));
        component.setComplete(
          typeof message.exitCode === "number" ? message.exitCode : undefined,
          message.cancelled === true,
          undefined,
          typeof message.fullOutputPath === "string"
            ? message.fullOutputPath
            : undefined,
        );
        this.add(component);
        break;
      }
    }
  }
  event(event: AgentSessionEvent) {
    if (event.type === "entry_appended") {
      // Boundary messages bypass message_end. Pi projects displayable entries;
      // metadata entries produce no messages, just as when restoring history.
      for (const message of sessionEntryToContextMessages(event.entry))
        this.append(message as unknown as Message);
    } else if (
      event.type === "message_start" &&
      event.message.role === "assistant"
    )
      this.assistant(event.message as unknown as Message, true);
    else if (event.type === "message_update")
      this.assistant(event.message as unknown as Message, true);
    else if (event.type === "message_end") {
      const message = event.message as unknown as Message;
      if (message.role === "assistant" && this.streaming) {
        this.streaming.updateContent(event.message as AssistantMessage, false);
        if (Array.isArray(message.content))
          for (const part of message.content)
            if (part?.type === "toolCall" && part.id && part.name) {
              this.ensureTool(
                part.id,
                part.name,
                part.arguments,
              ).setArgsComplete();
              this.finishUnexecutedTool(message, part.id);
            }
        this.streaming = undefined;
      } else this.append(message);
    } else if (event.type === "tool_execution_start") {
      const component = this.ensureTool(
        event.toolCallId,
        event.toolName,
        event.args,
      );
      component.setArgsComplete();
      component.markExecutionStarted();
    } else if (event.type === "tool_execution_update") {
      this.result(
        {
          ...event.partialResult,
          toolCallId: event.toolCallId,
          isError: false,
        },
        true,
      );
    } else if (event.type === "tool_execution_end") {
      this.result({
        ...event.result,
        toolCallId: event.toolCallId,
        isError: event.isError,
      });
    }
  }
  setExpanded(expanded: boolean) {
    this.expanded = expanded;
    for (const component of this.components) component.setExpanded?.(expanded);
  }
  setHideThinking(hide: boolean) {
    this.hideThinking = hide;
    for (const component of this.components)
      component.setHideThinkingBlock?.(hide);
  }
  invalidate() {
    for (const component of this.components) component.invalidate();
  }
  dispose() {
    for (const component of this.components) component.dispose?.();
    this.components.length = 0;
    this.tools.clear();
    this.completedTools.clear();
    this.streaming = undefined;
  }
}

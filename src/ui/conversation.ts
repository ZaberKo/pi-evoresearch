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
  truncateTail,
  type AgentSessionEvent,
  type ToolDefinition,
  type SessionEntry,
  type MarkdownTransformer,
  type MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component, type TUI } from "@earendil-works/pi-tui";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, NestedToolCalls } from "@earendil-works/pi-ai";
import {
  BACKGROUND_JOBS_NOTIFICATION,
  BACKGROUND_JOBS_TITLE,
} from "../background/notification.js";
import { NestedCallsView } from "./nested-calls.js";
import { panelPreferences, type PanelPreferences } from "./preferences.js";

export type NativeEntry = {
  id?: string;
  type?: string;
  summary?: string;
  content?: unknown;
  message?: Record<string, unknown>;
  [key: string]: unknown;
};
type Message = Record<string, unknown>;
type ToolResult = Parameters<ToolExecutionComponent["updateResult"]>[0];
type DisposableComponent = Component & {
  dispose?(): void;
  setExpanded?(expanded: boolean): void;
  setHideThinkingBlock?(hide: boolean): void;
};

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
  private completedTools = new Map<
    string,
    { result: ToolResult; component: ToolExecutionComponent | Text }
  >();
  private nested = new Map<string, NestedCallsView>();
  private checkpoint: number | undefined;
  constructor(
    private tui: TUI,
    private cwd: string,
    private sources: ConversationSources = {},
    private showHidden = false,
    private preferences: PanelPreferences = panelPreferences(),
  ) {
    this.hideThinking = preferences.hideThinking;
  }

  private markdownTheme() {
    return {
      ...getMarkdownTheme(),
      codeBlockIndent: this.preferences.codeBlockIndent,
    };
  }

  reset(entries: NativeEntry[]) {
    this.dispose();
    this.appendEntries(entries);
  }

  private appendEntries(entries: NativeEntry[]) {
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

  /** The durable prefix can be reused after all of its tool calls have returned. */
  markCheckpoint(): boolean {
    if (
      this.streaming ||
      [...this.tools.keys()].some((id) => !this.completedTools.has(id))
    )
      return false;
    this.checkpoint = this.components.length;
    this.clearToolState();
    return true;
  }

  replaceAfterCheckpoint(entries: NativeEntry[]) {
    if (this.checkpoint === undefined) return;
    for (const component of this.components.splice(this.checkpoint))
      component.dispose?.();
    this.clearToolState();
    this.appendEntries(entries);
  }

  /** A live history page contains finished turns before the current components. */
  prependCompleted(entries: NativeEntry[]): Component[] {
    const page = new ConversationView(
      this.tui,
      this.cwd,
      this.sources,
      this.showHidden,
      this.preferences,
    );
    page.setExpanded(this.expanded);
    page.setHideThinking(this.hideThinking);
    page.reset(entries);
    this.components.unshift(...page.components);
    return page.components;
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
      component = new ToolExecutionComponent(
        name,
        id,
        args,
        this.preferences.tools,
        definition ?? {},
        this.tui,
        this.cwd,
      );
      this.tools.set(id, component);
      const fallback = this.completedTools.get(id);
      if (fallback?.component instanceof Text) {
        const index = this.components.indexOf(fallback.component);
        this.components.splice(index, 1, component);
        fallback.component = component;
        component.setExpanded(this.expanded);
        component.markExecutionStarted();
        component.updateResult(fallback.result);
      } else this.add(component);
    } else component.updateArgs(args);
    return component;
  }
  private assistant(message: Message, streaming: boolean) {
    let component = streaming ? this.streaming : undefined;
    if (!component) {
      component = new AssistantMessageComponent(
        undefined,
        false,
        this.markdownTheme(),
        undefined,
        this.preferences.outputPad,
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
  private result(
    message: Message,
    options: { partial?: boolean; canonical?: boolean } = {},
  ) {
    const { partial = false, canonical = false } = options;
    const id = String(message.toolCallId);
    // Pi attaches the canonical nested record at message_start, after the
    // outer tool_execution_end. Accept it even if that tool was already drawn.
    const nested = message.nestedCalls as NestedToolCalls | undefined;
    if (nested) {
      const parent =
        this.tools.get(id) ??
        this.ensureTool(
          id,
          String(message.toolName ?? "Tool result"),
          undefined,
        );
      const existing = this.nested.get(id);
      if (existing) existing.record = nested;
      else {
        const component = new NestedCallsView(nested);
        component.setExpanded(this.expanded);
        this.components.splice(
          this.components.indexOf(parent) + 1,
          0,
          component,
        );
        this.nested.set(id, component);
      }
    } else if (canonical) {
      const existing = this.nested.get(id);
      if (existing) {
        this.components.splice(this.components.indexOf(existing), 1);
        this.nested.delete(id);
      }
    }
    const result: ToolResult = {
      content: Array.isArray(message.content) ? message.content : [],
      details: message.details,
      isError: message.isError === true,
      durationMs:
        typeof message.durationMs === "number" ? message.durationMs : undefined,
    };
    const completed = this.completedTools.get(id);
    // message_end can contain an extension's replacement of the tool result.
    // Refresh the existing block when that final result changed; identical
    // completion events and late partial updates do not render it again.
    if (completed && (partial || isDeepStrictEqual(completed.result, result)))
      return;
    let component = this.tools.get(id) ?? completed?.component;
    if (component instanceof ToolExecutionComponent) {
      const tool = component;
      tool.markExecutionStarted();
      tool.updateResult(result, partial);
    } else if (!partial) {
      const text = "Tool result\n" + textContent(message.content);
      if (component instanceof Text) component.setText(text);
      else {
        component = new Text(text, 0, 0);
        this.add(component);
      }
    }
    if (!partial && component)
      this.completedTools.set(id, {
        result: structuredClone(result),
        component,
      });
  }
  append(message: Message) {
    switch (message.role) {
      case "assistant":
        this.assistant(message, false);
        break;
      case "toolResult":
        this.result(message, { canonical: true });
        break;
      case "user": {
        const text = textContent(message.content);
        const skill = parseSkillBlock(text);
        if (skill) {
          this.add(
            new SkillInvocationMessageComponent(
              skill,
              this.markdownTheme(),
              this.preferences.outputPad,
            ),
          );
          if (skill.userMessage)
            this.add(
              new UserMessageComponent(
                skill.userMessage,
                this.markdownTheme(),
                this.preferences.outputPad,
                this.sources.markdown?.(),
              ),
            );
        } else if (text)
          this.add(
            new UserMessageComponent(
              text,
              this.markdownTheme(),
              this.preferences.outputPad,
              this.sources.markdown?.(),
            ),
          );
        break;
      }
      case "custom": {
        if (message.display || this.showHidden) {
          const customType = String(message.customType);
          const backgroundJobs = customType === BACKGROUND_JOBS_NOTIFICATION;
          this.add(
            new CustomMessageComponent(
              (backgroundJobs
                ? { ...message, customType: BACKGROUND_JOBS_TITLE }
                : message) as unknown as ConstructorParameters<
                typeof CustomMessageComponent
              >[0],
              backgroundJobs ? undefined : this.sources.message?.(customType),
              this.markdownTheme(),
              this.preferences.outputPad,
            ),
          );
        }
        break;
      }
      case "compactionSummary":
        this.add(
          new CompactionSummaryMessageComponent(
            message as unknown as ConstructorParameters<
              typeof CompactionSummaryMessageComponent
            >[0],
            this.markdownTheme(),
            this.preferences.outputPad,
          ),
        );
        break;
      case "branchSummary":
        this.add(
          new BranchSummaryMessageComponent(
            message as unknown as ConstructorParameters<
              typeof BranchSummaryMessageComponent
            >[0],
            this.markdownTheme(),
            this.preferences.outputPad,
          ),
        );
        break;
      case "bashExecution": {
        const component = new BashExecutionComponent(
          String(message.command ?? ""),
          this.tui,
          message.excludeFromContext === true,
          this.preferences.outputPad,
        );
        const output = String(message.output ?? "");
        if (output) component.appendOutput(output);
        component.setComplete(
          typeof message.exitCode === "number" ? message.exitCode : undefined,
          message.cancelled === true,
          undefined,
          typeof message.fullOutputPath === "string"
            ? message.fullOutputPath
            : undefined,
        );
        // JSONL keeps only a truncation flag. Add the saved warning when the
        // native component did not truncate its normalized output itself.
        if (
          message.truncated === true &&
          typeof message.fullOutputPath === "string" &&
          !truncateTail(component.getOutput()).truncated
        )
          component.addChild(
            new Text(
              `Output truncated. Full output: ${message.fullOutputPath}`,
              this.preferences.outputPad,
              0,
            ),
          );
        this.add(component);
        break;
      }
    }
  }
  event(event: AgentSessionEvent) {
    // Nested execution events have no independent transcript messages. The
    // parent's native nestedCalls record is rendered on completion and replay.
    if ("parentToolCallId" in event && event.parentToolCallId) return;
    if (event.type === "entry_appended") {
      // Boundary messages bypass message_end. Pi projects displayable entries;
      // metadata entries produce no messages, just as when restoring history.
      for (const message of sessionEntryToContextMessages(event.entry))
        this.append(message as unknown as Message);
    } else if (
      event.type === "message_start" &&
      event.message.role === "toolResult"
    ) {
      this.result(event.message as unknown as Message);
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
        { partial: true },
      );
    } else if (event.type === "tool_execution_end") {
      this.result({
        ...event.result,
        toolCallId: event.toolCallId,
        isError: event.isError,
        durationMs: event.durationMs,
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
    this.checkpoint = undefined;
    this.clearToolState();
  }
  private clearToolState() {
    this.tools.clear();
    this.completedTools.clear();
    this.nested.clear();
    this.streaming = undefined;
  }
}

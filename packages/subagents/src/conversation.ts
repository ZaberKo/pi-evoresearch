import {
  AssistantMessageComponent,
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  SkillInvocationMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  createReadToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  parseSkillBlock,
  sessionEntryToContextMessages,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  ScrollView,
  stripTerminalSequences,
  type ScrollViewOptions,
  type TUI,
} from "@earendil-works/pi-tui";
import type { Info, AgentManager } from "./runtime-types.js";
import {
  messageRenderers,
  spawnRenderer,
  sendRenderer,
} from "./presentation.js";

// Pi exposes built-in tool renderers through their definitions. Never execute a
// tool during replay. Unknown extension tools use Pi's standard fallback.
type ToolSource = ConstructorParameters<typeof ToolExecutionComponent>[4];
const definitions = new Map<string, (cwd: string) => ToolSource>([
  ["subagent_spawn", () => spawnRenderer],
  ["send_message", () => sendRenderer],
  ["read", createReadToolDefinition],
  ["edit", createEditToolDefinition],
  ["write", createWriteToolDefinition],
  ["bash", createBashToolDefinition],
  ["powershell", createPowerShellToolDefinition],
  ["grep", createGrepToolDefinition],
  ["find", createFindToolDefinition],
  ["ls", createLsToolDefinition],
]);

// Only mount the transcript. Pi's input editor and footer belong to the parent.
export class Transcript extends Container {
  private tools = new Map<string, ToolExecutionComponent>();
  constructor(
    private tui: TUI,
    private cwd: string,
  ) {
    super();
  }

  append(entry: SessionEntry) {
    for (const message of sessionEntryToContextMessages(entry)) {
      switch (message.role) {
        case "user": {
          const raw =
            typeof message.content === "string"
              ? message.content
              : message.content
                  .map((block) =>
                    block.type === "text" ? block.text : "[image]",
                  )
                  .join("\n");
          const text = stripTerminalSequences(raw).replace(
            /^<subagent_context>\nID: [a-z0-9]{6}\nParent ID: [a-z0-9]{6}\n(?:[\s\S]*?\n)?<\/subagent_context>\n<task>\n([\s\S]*)\n<\/task>$/,
            "$1",
          );
          const skill = parseSkillBlock(text);
          if (skill) this.addChild(new SkillInvocationMessageComponent(skill));
          const prompt = skill ? skill.userMessage : text;
          if (prompt) this.addChild(new UserMessageComponent(prompt));
          break;
        }
        case "assistant": {
          this.addChild(new AssistantMessageComponent(message, true));
          for (const block of message.content) {
            if (block.type !== "toolCall") continue;
            const tool = this.tool(block.id, block.name, block.arguments);
            tool.setArgsComplete();
            if (
              message.stopReason === "aborted" ||
              message.stopReason === "error"
            ) {
              tool.updateResult({
                isError: true,
                content: [
                  {
                    type: "text",
                    text: message.errorMessage || "Tool call interrupted.",
                  },
                ],
              });
            }
          }
          break;
        }
        case "toolResult": {
          const tool =
            this.tools.get(message.toolCallId) ??
            this.tool(message.toolCallId, message.toolName, {});
          tool.updateResult(message);
          break;
        }
        case "custom":
          if (message.display)
            this.addChild(
              new CustomMessageComponent(
                message,
                messageRenderers.get(message.customType),
              ),
            );
          break;
        case "bashExecution": {
          const bash = new BashExecutionComponent(
            message.command,
            this.tui,
            message.excludeFromContext,
          );
          bash.appendOutput(message.output);
          bash.setComplete(
            message.exitCode,
            message.cancelled,
            undefined,
            message.fullOutputPath,
            message.fullOutputError,
          );
          this.addChild(bash);
          break;
        }
        case "branchSummary":
          this.addChild(new BranchSummaryMessageComponent(message));
          break;
        case "compactionSummary":
          this.addChild(new CompactionSummaryMessageComponent(message));
          break;
      }
    }
  }
  private tool(id: string, name: string, args: unknown) {
    const definition = definitions.get(name)?.(this.cwd);
    const tool = new ToolExecutionComponent(
      name,
      id,
      args,
      { showImages: false },
      definition ?? {},
      this.tui,
      this.cwd,
    );
    this.tools.set(id, tool);
    this.addChild(tool);
    return tool;
  }

  setExpanded(expanded: boolean) {
    for (const child of this.children) {
      if ("setExpanded" in child && typeof child.setExpanded === "function")
        child.setExpanded(expanded);
    }
  }
}

export class Conversation {
  private key = "";
  private count = 0;
  private lastId?: string;
  private transcript?: Transcript;
  private rows = 0;
  expanded = false;
  // Pi owns following, scrollbar visibility and its timeout. Overlays return
  // plain lines, so the panel paints the scrollbar and handles dragging itself.
  readonly view: ScrollView;

  constructor(
    options: Pick<
      ScrollViewOptions,
      "scrollbar" | "scrollbarTrackStyle" | "scrollbarThumbStyle"
    > = {},
  ) {
    const document = {
      render: (width: number) => this.transcript?.render(width) ?? [],
      invalidate: () => this.transcript?.invalidate(),
    };
    this.view = new ScrollView(document, { ...options, follow: "end" });
  }

  invalidate() {
    this.transcript?.invalidate();
  }
  dispose() {
    // Also cancels the pending hide timer.
    this.view.setScrollbar("hidden");
  }
  toggleOutput() {
    this.expanded = !this.expanded;
    this.transcript?.setExpanded(this.expanded);
  }

  scroll(delta: number) {
    if (delta === -Infinity) this.view.scrollToStart();
    else if (delta === Infinity) this.view.scrollToEnd();
    else this.view.scrollBy(delta);
  }

  // The same geometry as Pi's own scrollbar.
  private thumb() {
    const height = this.view.viewportHeight;
    const size = Math.max(
      Math.min(2, height),
      Math.min(height, Math.round((height * height) / Math.max(1, this.rows))),
    );
    const range = Math.max(0, this.rows - height);
    const room = height - size;
    const start = range ? Math.round((this.view.scrollTop / range) * room) : 0;
    return { start, size, range, room };
  }

  scrollbarCell(row: number) {
    const { view } = this;
    if (!view.isScrollbarVisible || row < 0) return " ";
    const { start, size } = this.thumb();
    return row >= start && row < start + size
      ? view.scrollbarThumbStyle(view.isScrollbarActive ? "█" : "┃")
      : view.scrollbarTrackStyle("│");
  }

  /** Start dragging at a track row. Returns a handler for the following rows. */
  grabScrollbar(row: number) {
    const { start, size, range } = this.thumb();
    if (!range || this.view.scrollbar === "hidden") return;
    const onThumb = row >= start && row < start + size;
    const grip = onThumb ? row - start : Math.floor(size / 2);
    const drag = (row: number) => {
      const { range, room } = this.thumb();
      const top = Math.max(0, Math.min(room, row - grip));
      this.view.scrollTo(room ? Math.round((top / room) * range) : 0);
    };
    if (!onThumb) drag(row);
    return drag;
  }

  render(
    manager: Pick<AgentManager, "entries" | "liveLeaf">,
    agent: Info,
    tui: TUI,
    width: number,
    height: number,
  ) {
    const key = [agent.id, agent.started, agent.ended, agent.status].join("/");
    // Finished sessions can require reopening a JSONL file. On a live branch
    // retain Pi's rendered components and append only newly committed entries.
    const changed =
      agent.status === "running" &&
      (manager.liveLeaf(agent.id) ?? undefined) !== this.lastId;
    if (!this.transcript || key !== this.key || changed) {
      const entries = manager.entries(agent.id);
      let start = this.count;
      if (
        !this.transcript ||
        key !== this.key ||
        entries[start - 1]?.id !== this.lastId
      ) {
        this.transcript = new Transcript(tui, agent.cwd);
        start = 0;
      }
      for (let i = start; i < entries.length; i++)
        this.transcript.append(entries[i]!);
      if (this.expanded && entries.length > start)
        this.transcript.setExpanded(true);
      this.key = key;
      this.count = entries.length;
      this.lastId = entries.at(-1)?.id;
    }
    const lines = this.transcript.render(width);
    this.rows = lines.length;
    this.view.updateLayout(lines.length, height, () => tui.requestRender());
    // Pi marks where messages start with OSC 133. In a side pane the marker lands
    // mid-row, and terminals such as Rex then continue on the next row.
    return lines
      .slice(this.view.scrollTop, this.view.scrollTop + height)
      .map((line) => line.replace(/\x1b\]133;[ABC](?:\x07|\x1b\\)/g, ""));
  }
}

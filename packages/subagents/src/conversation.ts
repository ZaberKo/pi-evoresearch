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
  stripTerminalSequences,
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
            /^<subagent_context>\nID: [a-z0-9]{6}\nParent ID: [a-z0-9]{6}\n<\/subagent_context>\n<task>\n([\s\S]*)\n<\/task>$/,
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
  private expanded = false;
  offset = 0;
  following = true;
  maxOffset = 0;

  invalidate() {
    this.transcript?.invalidate();
  }
  toggleOutput() {
    this.expanded = !this.expanded;
    this.transcript?.setExpanded(this.expanded);
  }

  scroll(delta: number) {
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
    this.following = this.offset === this.maxOffset;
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
    this.maxOffset = Math.max(0, lines.length - height);
    this.offset = this.following
      ? this.maxOffset
      : Math.min(this.maxOffset, this.offset);
    this.following = this.offset === this.maxOffset;
    return lines.slice(this.offset, this.offset + height);
  }
}

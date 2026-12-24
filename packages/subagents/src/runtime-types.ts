import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentDefinition, Settings } from "./definitions.js";
import type { Manager } from "./manager.js";

export type StopSource = "tool" | "user";
export type Status = "running" | "idle" | "failed" | "stopped" | "interrupted";
export interface Spawn {
  agent_type?: string;
  description: string;
  task: string;
  model?: string;
  effort?: string | null;
}
export interface Info {
  id: string;
  parent_id: string;
  agent_type: string;
  description: string;
  status: Status;
  session_id: string;
  session_file?: string;
  cwd: string;
  model: string;
  effort: string;
  /** Stable across follow-ups. Older saved sessions lack this field. */
  creation_order?: number;
  started: number;
  ended?: number;
  result?: string;
  tokens: number;
}
export interface Delivery {
  id: string; // message ID, used for delivery receipts
  from: string;
  to: string;
  content: string;
  kind: "message" | "completion";
}
export interface ChildInput {
  /** One-based spawn order across the entire delegation tree. */
  creationOrder: number;
  cwd: string;
  manager: SessionManager;
  tools: string[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  model: NonNullable<ExtensionContext["model"]>;
  thinkingLevel: NonNullable<ExtensionContext["thinkingLevel"]>;
  extensionFactory: ExtensionFactory;
}
export interface SubagentOptions {
  /** Host constraints for the initial task message of a new, non-fork session. */
  taskContext?: string;
  configRoot?: string;
  agentDir?: string;
  createChild?(input: ChildInput): Promise<AgentSession>;
  definitions?: AgentDefinition[];
  controller?(activity: { count(): number; shutdown(): Promise<void> }): void;
  onSession?(manager: SessionManager): void;
  child?: {
    manager: Manager;
    id: string;
    depth: number;
    settings: Settings;
    canSpawn: boolean;
  };
}
export interface Sender {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  settings: Settings;
  definitions: AgentDefinition[];
  options: SubagentOptions;
  extension: (options: SubagentOptions) => ExtensionFactory;
  changed?: () => void;
}
export interface AgentManager {
  readonly rootId: string;
  attach(sender: Sender, id?: string): void;
  detach(id?: string): void;
  close(): Promise<void>;
  spawn(parentId: string, params: Spawn): Info;
  status(parentId: string, id?: string): Info[];
  liveLeaf(id: string): string | null | undefined;
  entries(id: string): SessionEntry[];
  send(
    from: string,
    to: string,
    message: string,
    wait?: number,
    signal?: AbortSignal,
  ): Promise<Delivery | undefined>;
  wait(
    from: string,
    ids?: string[],
    wait?: number,
    signal?: AbortSignal,
  ): Promise<Delivery | undefined>;
  stop(parentId: string, id: string, source: StopSource): Promise<void>;
  all(): Info[];
  flush(): void;
}

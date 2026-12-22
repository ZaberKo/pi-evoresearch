import {
  getAgentDir,
  parseFrontmatter,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SubagentOptions } from "./runtime-types.js";

export const effortLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function parseEffort(value: unknown) {
  const level = effortLevels.find((level) => level === value);
  if (!level) throw new Error("Unsupported effort: " + String(value));
  return level;
}

export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  model?: string;
  effort?: string;
  tools?: string[];
  disallowedTools?: string[];
}

export interface Settings {
  maxConcurrent: number;
  maxDepth: number;
}

export const configKey = "@zaberchann/pi-subagents";

export function readSettings(settings: object): Settings {
  const value = (settings as Record<string, unknown>)[configKey];
  if (
    value !== undefined &&
    (!value || typeof value !== "object" || Array.isArray(value))
  )
    throw new Error(`${configKey} must be an object in settings.json.`);
  const { maxConcurrent = 8, maxDepth = 2 } = (value ??
    {}) as Partial<Settings>;
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)
    throw new Error("maxConcurrent must be a positive integer.");
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0)
    throw new Error("maxDepth must be a non-negative integer.");
  return { maxConcurrent, maxDepth };
}

function field(value: unknown, key: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${key} must be a non-empty string.`);
  return value.trim();
}

export function parseAgentMarkdown(markdown: string): AgentDefinition {
  const { frontmatter, body } =
    parseFrontmatter<Record<string, unknown>>(markdown);
  const name = field(frontmatter.name, "name");
  if (name === "fork" || !/^[a-zA-Z0-9_-]+$/.test(name))
    throw new Error(`Invalid or reserved agent name: ${name}`);
  const agent: AgentDefinition = {
    name,
    description: field(frontmatter.description, "description"),
    systemPrompt: field(body, "Agent instructions"),
  };
  if (frontmatter.model !== undefined)
    agent.model = field(frontmatter.model, "model");
  if (frontmatter.effort != null)
    agent.effort = parseEffort(frontmatter.effort);
  for (const key of ["tools", "disallowedTools"] as const) {
    const list = frontmatter[key];
    if (list === undefined) continue;
    const values = typeof list === "string" ? list.split(",") : list;
    if (!Array.isArray(values))
      throw new Error(`${key} must be a list of tool names.`);
    agent[key] = values.map((value) => field(value, key));
  }
  return agent;
}

export function loadDefinitions(
  ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
  options: SubagentOptions,
  warn: (message: string) => void,
): AgentDefinition[] {
  const agents = new Map<string, AgentDefinition>();
  const paths = [
    fileURLToPath(new URL("../agents/", import.meta.url)),
    join(options.agentDir ?? getAgentDir(), "agents"),
  ];
  if (ctx.isProjectTrusted())
    paths.push(join(options.configRoot ?? ctx.cwd, ".pi", "agents"));
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const names = readdirSync(path, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .map((e) => e.name)
      .sort();
    for (const name of names) {
      const file = join(path, name);
      try {
        const agent = parseAgentMarkdown(readFileSync(file, "utf8"));
        agents.set(agent.name, agent);
      } catch (error) {
        warn(
          `Skipping ${file}. ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }
  for (const def of options.definitions ?? []) agents.set(def.name, def);
  return [...agents.values()];
}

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
  maxSubagents: number;
  maxDepth: number;
}

type ConfigContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;

function configDirs(ctx: ConfigContext, options: SubagentOptions) {
  const dirs = [options.agentDir ?? getAgentDir()];
  if (ctx.isProjectTrusted())
    dirs.push(join(options.configRoot ?? ctx.cwd, ".pi"));
  return dirs;
}

export function readSettings(
  ctx: ConfigContext,
  options: SubagentOptions,
): Settings {
  const settings = { maxSubagents: 8, maxDepth: 2 };
  for (const dir of configDirs(ctx, options)) {
    const file = join(dir, "subagents.json");
    if (!existsSync(file)) continue;
    try {
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Expected a JSON object.");
      const {
        maxSubagents = settings.maxSubagents,
        maxDepth = settings.maxDepth,
      } = value;
      if (!Number.isSafeInteger(maxSubagents) || maxSubagents < 1)
        throw new Error("maxSubagents must be a positive integer.");
      if (!Number.isSafeInteger(maxDepth) || maxDepth < 0)
        throw new Error("maxDepth must be a non-negative integer.");
      settings.maxSubagents = maxSubagents;
      settings.maxDepth = maxDepth;
    } catch (error) {
      throw new Error(
        `Cannot load ${file}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return settings;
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
  ctx: ConfigContext,
  options: SubagentOptions,
  warn: (message: string) => void,
): AgentDefinition[] {
  const agents = new Map<string, AgentDefinition>();
  const paths = [
    fileURLToPath(new URL("../agents/", import.meta.url)),
    ...configDirs(ctx, options).map((dir) => join(dir, "agents")),
  ];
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

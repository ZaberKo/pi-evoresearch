import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type {
  FrameworkConfig,
  ResolvedConfig,
  Role,
  RoleConfig,
} from "../protocol/index.js";

export type ConfigInput = {
  llm?: Partial<FrameworkConfig["llm"]>;
  roles?: Partial<Record<Role, RoleConfig>>;
  context?: {
    researcher?: Partial<FrameworkConfig["context"]["researcher"]>;
    worker_inheritance?: Partial<
      FrameworkConfig["context"]["worker_inheritance"]
    >;
  };
};
export const DEFAULT_CONFIG: FrameworkConfig = {
  llm: { max_concurrent_requests: 4, request_timeout_seconds: 600 },
  roles: { researcher: {}, worker: {}, reviewer: {} },
  context: {
    researcher: {
      compact_at: 0.7,
      summary_tokens: 12000,
      keep_recent_tokens: 20000,
    },
    worker_inheritance: { summary_tokens: 12000 },
  },
};
function record(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${where} must be an object`);
  return value as Record<string, unknown>;
}
function keys(
  value: Record<string, unknown>,
  allowed: string[],
  where: string,
): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key))
      throw new Error(`Unknown ${where} field: ${key}`);
}
function positive(value: unknown, where: string, integer = true): void {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    (integer && !Number.isSafeInteger(value))
  )
    throw new Error(
      `${where} must be a positive ${integer ? "safe integer" : "number"}`,
    );
}
function parseJsonc(input: string): unknown {
  let json = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (c === '"') {
      const start = i++;
      while (i < input.length) {
        if (input[i] === "\\") {
          i += 2;
          continue;
        }
        if (input[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      json += input.slice(start, i);
      continue;
    }
    if (c === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/"))
        i++;
      if (i >= input.length)
        throw new SyntaxError("Unterminated block comment");
      i += 2;
      continue;
    }
    json += c;
    i++;
  }
  let stripped = "";
  i = 0;
  while (i < json.length) {
    if (json[i] === '"') {
      const start = i++;
      while (i < json.length) {
        if (json[i] === "\\") {
          i += 2;
          continue;
        }
        if (json[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      stripped += json.slice(start, i);
      continue;
    }
    if (json[i] === ",") {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j]!)) j++;
      if (json[j] === "}" || json[j] === "]") {
        i++;
        continue;
      }
    }
    stripped += json[i];
    i++;
  }
  return JSON.parse(stripped);
}
export function parseConfig(input: string | unknown): ConfigInput {
  const root = record(
    typeof input === "string" ? parseJsonc(input) : input,
    "config",
  );
  keys(root, ["llm", "roles", "context"], "config");
  if (root.llm !== undefined) {
    const llm = record(root.llm, "llm");
    keys(llm, ["max_concurrent_requests", "request_timeout_seconds"], "llm");
    if (llm.max_concurrent_requests !== undefined)
      positive(llm.max_concurrent_requests, "llm.max_concurrent_requests");
    if (llm.request_timeout_seconds !== undefined)
      positive(
        llm.request_timeout_seconds,
        "llm.request_timeout_seconds",
        false,
      );
  }
  if (root.roles !== undefined) {
    const roles = record(root.roles, "roles");
    keys(roles, ["researcher", "worker", "reviewer"], "roles");
    for (const [name, value] of Object.entries(roles)) {
      const role = record(value, `roles.${name}`);
      keys(role, ["model", "thinking"], `roles.${name}`);
      if (
        role.model !== undefined &&
        (typeof role.model !== "string" ||
          !/^[^\s/]+\/[^\s]+$/.test(role.model))
      )
        throw new Error(`roles.${name}.model must be provider/model`);
      if (
        role.thinking !== undefined &&
        (typeof role.thinking !== "string" ||
          !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
            role.thinking,
          ))
      )
        throw new Error(`Invalid roles.${name}.thinking`);
    }
  }
  if (root.context !== undefined) {
    const context = record(root.context, "context");
    keys(context, ["researcher", "worker_inheritance"], "context");
    if (context.researcher !== undefined) {
      const r = record(context.researcher, "context.researcher");
      keys(
        r,
        ["compact_at", "summary_tokens", "keep_recent_tokens"],
        "context.researcher",
      );
      if (
        r.compact_at !== undefined &&
        (typeof r.compact_at !== "number" ||
          !Number.isFinite(r.compact_at) ||
          r.compact_at <= 0 ||
          r.compact_at >= 1)
      )
        throw new Error(
          "context.researcher.compact_at must be between 0 and 1",
        );
      for (const k of ["summary_tokens", "keep_recent_tokens"])
        if (r[k] !== undefined) positive(r[k], `context.researcher.${k}`);
    }
    if (context.worker_inheritance !== undefined) {
      const w = record(
        context.worker_inheritance,
        "context.worker_inheritance",
      );
      keys(w, ["summary_tokens"], "context.worker_inheritance");
      if (w.summary_tokens !== undefined)
        positive(w.summary_tokens, "context.worker_inheritance.summary_tokens");
    }
  }
  return structuredClone(root) as ConfigInput;
}
export function mergeConfig(
  global: ConfigInput = {},
  project: ConfigInput = {},
): ResolvedConfig {
  // Validate even programmatic callers; never silently drop misspelled policy.
  parseConfig(global);
  parseConfig(project);
  const roles = {} as Record<Role, RoleConfig>;
  for (const role of ["researcher", "worker", "reviewer"] as const)
    roles[role] = { ...global.roles?.[role], ...project.roles?.[role] };
  return {
    effective: {
      llm: {
        ...DEFAULT_CONFIG.llm,
        ...global.llm,
        ...project.llm,
      },
      roles,
      context: {
        researcher: {
          ...DEFAULT_CONFIG.context.researcher,
          ...global.context?.researcher,
          ...project.context?.researcher,
        },
        worker_inheritance: {
          ...DEFAULT_CONFIG.context.worker_inheritance,
          ...global.context?.worker_inheritance,
          ...project.context?.worker_inheritance,
        },
      },
    },
    pi_model_defaults: {},
    sources: [],
  };
}
export async function resolveConfig(
  repo: string,
  agentDir: string,
): Promise<ResolvedConfig> {
  const sources: ResolvedConfig["sources"] = [];
  const load = async (
    file: string,
    scope: "global" | "project",
  ): Promise<ConfigInput> => {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    sources.push({
      path: file,
      scope,
      hash: createHash("sha256").update(raw).digest("hex"),
    });
    try {
      return parseConfig(raw);
    } catch (error) {
      throw new Error(
        `Invalid configuration ${file}: ${(error as Error).message}`,
      );
    }
  };
  const pick = async (files: string[]): Promise<string | undefined> => {
    const found: string[] = [];
    for (const file of files) {
      try {
        await access(file);
        found.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (found.length > 1)
      throw new Error(`Keep one configuration file: ${found.join(" and ")}`);
    return found[0];
  };
  const globalFile = await pick([
    path.join(agentDir, "evoresearch/config.jsonc"),
    path.join(agentDir, "evoresearch/config.json"),
  ]);
  const projectFile = await pick([
    path.join(repo, ".pi/evoresearch.jsonc"),
    path.join(repo, ".pi/evoresearch.json"),
  ]);
  const global = globalFile ? await load(globalFile, "global") : {};
  const project = projectFile ? await load(projectFile, "project") : {};
  return { ...mergeConfig(global, project), sources };
}

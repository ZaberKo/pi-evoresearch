import type { CompactionSettings } from "@earendil-works/pi-coding-agent";
import { isIP } from "node:net";
import { access, readFile } from "node:fs/promises";
import path, { isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import type {
  FrameworkConfig,
  ResolvedConfig,
  Role,
  RoleConfig,
} from "../protocol/index.js";

export type ConfigInput = {
  dashboard_ip?: string;
  dashboard_port?: number;
  dashboard_tls?: { cert_path: string; key_path: string } | null;
  llm?: Partial<FrameworkConfig["llm"]>;
  roles?: Partial<Record<Role, RoleConfig>>;
};
export const DEFAULT_CONFIG: FrameworkConfig = {
  dashboard_ip: "127.0.0.1",
  dashboard_port: 40233,
  dashboard_tls: null,
  llm: { max_concurrent_requests: 4, request_timeout_seconds: 600 },
  roles: {
    researcher: {},
    worker: { inheritance_summary_tokens: 12000 },
    reviewer: {},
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

/** Merge only native compaction fields, preserving partial per-model overrides. */
export function mergeCompaction(
  base: CompactionSettings = {},
  override: CompactionSettings = {},
): CompactionSettings {
  const merged = { ...base, ...override };
  if (base.modelOverrides || override.modelOverrides) {
    merged.modelOverrides = Object.fromEntries(
      [
        ...new Set([
          ...Object.keys(base.modelOverrides ?? {}),
          ...Object.keys(override.modelOverrides ?? {}),
        ]),
      ].map((model) => [
        model,
        {
          ...base.modelOverrides?.[model],
          ...override.modelOverrides?.[model],
        },
      ]),
    );
  }
  return structuredClone(merged);
}
function validateCompaction(value: unknown, where: string): void {
  const compaction = record(value, where);
  keys(
    compaction,
    ["enabled", "reserveTokens", "keepRecentTokens", "modelOverrides"],
    where,
  );
  if (
    compaction.enabled !== undefined &&
    typeof compaction.enabled !== "boolean"
  )
    throw new Error(`${where}.enabled must be a boolean`);
  const tokens = (settings: Record<string, unknown>, name: string) => {
    for (const key of ["reserveTokens", "keepRecentTokens"]) {
      const n = settings[key];
      if (
        n !== undefined &&
        (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      )
        throw new Error(`${name}.${key} must be a non-negative safe integer`);
    }
  };
  tokens(compaction, where);
  if (compaction.modelOverrides !== undefined)
    for (const [model, value] of Object.entries(
      record(compaction.modelOverrides, `${where}.modelOverrides`),
    )) {
      if (!/^[^\s/]+\/[^\s]+$/.test(model))
        throw new Error(`${where}.modelOverrides keys must be provider/model`);
      const name = `${where}.modelOverrides[${JSON.stringify(model)}]`;
      const settings = record(value, name);
      keys(settings, ["reserveTokens", "keepRecentTokens"], name);
      tokens(settings, name);
    }
}

function parseJsonc(input: string): unknown {
  const errors: ParseError[] = [];
  const value = parse(input, errors, { allowTrailingComma: true });
  if (errors.length) {
    const first = errors[0]!;
    throw new SyntaxError(
      `Invalid JSONC at offset ${first.offset}: ${printParseErrorCode(first.error)}`,
    );
  }
  return value;
}
export function parseConfig(input: string | unknown): ConfigInput {
  const root = record(
    typeof input === "string" ? parseJsonc(input) : input,
    "config",
  );
  keys(
    root,
    ["dashboard_ip", "dashboard_port", "dashboard_tls", "llm", "roles"],
    "config",
  );
  if (
    root.dashboard_ip !== undefined &&
    (typeof root.dashboard_ip !== "string" ||
      !isIP(root.dashboard_ip) ||
      root.dashboard_ip.includes("%"))
  )
    throw new Error(
      "dashboard_ip must be an IPv4 or IPv6 address without a zone suffix",
    );
  if (
    root.dashboard_port !== undefined &&
    (typeof root.dashboard_port !== "number" ||
      !Number.isInteger(root.dashboard_port) ||
      root.dashboard_port < 0 ||
      root.dashboard_port > 65535)
  )
    throw new Error(
      "dashboard_port must be an integer from 0 to 65535 (0 selects an available port)",
    );
  if (root.dashboard_tls !== undefined && root.dashboard_tls !== null) {
    const tls = record(root.dashboard_tls, "dashboard_tls");
    keys(tls, ["cert_path", "key_path"], "dashboard_tls");
    for (const name of ["cert_path", "key_path"])
      if (typeof tls[name] !== "string" || !isAbsolute(tls[name]))
        throw new Error(`dashboard_tls.${name} must be an absolute path`);
  }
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
      keys(
        role,
        [
          "model",
          "thinkingLevel",
          "compaction",
          ...(name === "worker" ? ["inheritance_summary_tokens"] : []),
        ],
        `roles.${name}`,
      );
      if (role.compaction !== undefined)
        validateCompaction(role.compaction, `roles.${name}.compaction`);
      if (role.inheritance_summary_tokens !== undefined)
        positive(
          role.inheritance_summary_tokens,
          `roles.${name}.inheritance_summary_tokens`,
        );
      if (
        role.model !== undefined &&
        (typeof role.model !== "string" ||
          !/^[^\s/]+\/[^\s]+$/.test(role.model))
      )
        throw new Error(`roles.${name}.model must be provider/model`);
      if (
        role.thinkingLevel !== undefined &&
        (typeof role.thinkingLevel !== "string" ||
          !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
            role.thinkingLevel,
          ))
      )
        throw new Error(`Invalid roles.${name}.thinkingLevel`);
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
  for (const role of ["researcher", "worker", "reviewer"] as const) {
    const base = global.roles?.[role];
    const override = project.roles?.[role];
    roles[role] = { ...DEFAULT_CONFIG.roles[role], ...base, ...override };
    if (base?.compaction !== undefined || override?.compaction !== undefined)
      roles[role].compaction = mergeCompaction(
        base?.compaction,
        override?.compaction,
      );
  }
  return {
    effective: structuredClone({
      dashboard_ip:
        project.dashboard_ip ??
        global.dashboard_ip ??
        DEFAULT_CONFIG.dashboard_ip,
      dashboard_port:
        project.dashboard_port ??
        global.dashboard_port ??
        DEFAULT_CONFIG.dashboard_port,
      dashboard_tls:
        project.dashboard_tls !== undefined
          ? project.dashboard_tls
          : (global.dashboard_tls ?? DEFAULT_CONFIG.dashboard_tls),
      llm: {
        ...DEFAULT_CONFIG.llm,
        ...global.llm,
        ...project.llm,
      },
      roles,
    }),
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
    path.join(repo, ".pi/evoresearch/config.jsonc"),
    path.join(repo, ".pi/evoresearch/config.json"),
  ]);
  const global = globalFile ? await load(globalFile, "global") : {};
  const project = projectFile ? await load(projectFile, "project") : {};
  return { ...mergeConfig(global, project), sources };
}

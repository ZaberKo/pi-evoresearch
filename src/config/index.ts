import type { CompactionSettings } from "@earendil-works/pi-coding-agent";
import { isIP } from "node:net";
import { access, readFile } from "node:fs/promises";
import path, { isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { errorMessage } from "../util.js";
import type {
  FrameworkConfig,
  DashboardConfig,
  ResolvedConfig,
  Role,
  RoleConfig,
} from "../protocol/index.js";

export type ConfigInput = {
  worktree_gc?: Partial<FrameworkConfig["worktree_gc"]>;
  dashboard?: Partial<DashboardConfig>;
  llm?: Partial<FrameworkConfig["llm"]>;
  roles?: Partial<Record<Role, RoleConfig>>;
};
export type RuntimeConfig = Omit<ResolvedConfig, "effective"> & {
  effective: Omit<FrameworkConfig, "dashboard"> & {
    dashboard: DashboardConfig;
  };
};
export const DEFAULT_CONFIG: RuntimeConfig["effective"] = {
  worktree_gc: { enabled: true, keep_last: 50 },
  dashboard: {
    host: "127.0.0.1",
    port: 40233,
    tls: null,
    strict_host_check: false,
    basic_auth: null,
  },
  llm: { max_concurrent_requests: 4, request_timeout_seconds: 600 },
  roles: {
    researcher: {},
    worker: {},
    reviewer: {},
  },
};
/** Hostnames must resolve to a local interface when the server binds. */
function validDashboardHost(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.includes("%")) return false;
  if (isIP(value)) return true;
  return (
    value.length <= 253 &&
    value
      .split(".")
      .every((label) =>
        /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label),
      )
  );
}
/** Project credentials must not enter SQLite, events, role input or API snapshots. */
export function researchConfig(config: ResolvedConfig): ResolvedConfig {
  const { host, port, tls } = config.effective.dashboard;
  return {
    ...config,
    effective: { ...config.effective, dashboard: { host, port, tls } },
  };
}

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
  keys(root, ["dashboard", "llm", "roles", "worktree_gc"], "config");
  if (root.worktree_gc !== undefined) {
    const gc = record(root.worktree_gc, "worktree_gc");
    keys(gc, ["enabled", "keep_last"], "worktree_gc");
    if (gc.enabled !== undefined && typeof gc.enabled !== "boolean")
      throw new Error("worktree_gc.enabled must be a boolean");
    const n = gc.keep_last;
    if (
      n !== undefined &&
      (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    )
      throw new Error(
        "worktree_gc.keep_last must be a non-negative safe integer",
      );
  }
  if (root.dashboard !== undefined) {
    const dashboard = record(root.dashboard, "dashboard");
    keys(
      dashboard,
      ["host", "port", "tls", "strict_host_check", "basic_auth"],
      "dashboard",
    );
    if (dashboard.host !== undefined && !validDashboardHost(dashboard.host))
      throw new Error(
        "dashboard.host must be an IP address or hostname, without a scheme, port or path",
      );
    if (
      dashboard.port !== undefined &&
      (typeof dashboard.port !== "number" ||
        !Number.isInteger(dashboard.port) ||
        dashboard.port < 0 ||
        dashboard.port > 65535)
    )
      throw new Error(
        "dashboard.port must be an integer from 0 to 65535 (0 selects an available port)",
      );
    if (dashboard.tls !== undefined && dashboard.tls !== null) {
      const tls = record(dashboard.tls, "dashboard.tls");
      keys(tls, ["cert_path", "key_path"], "dashboard.tls");
      for (const name of ["cert_path", "key_path"])
        if (typeof tls[name] !== "string" || !isAbsolute(tls[name]))
          throw new Error(`dashboard.tls.${name} must be an absolute path`);
    }
    if (
      dashboard.strict_host_check !== undefined &&
      typeof dashboard.strict_host_check !== "boolean"
    )
      throw new Error("dashboard.strict_host_check must be a boolean");
    if (dashboard.basic_auth !== undefined && dashboard.basic_auth !== null) {
      const auth = record(dashboard.basic_auth, "dashboard.basic_auth");
      keys(auth, ["username", "password"], "dashboard.basic_auth");
      for (const name of ["username", "password"])
        if (
          typeof auth[name] !== "string" ||
          !auth[name] ||
          /[\x00-\x1f\x7f]/.test(auth[name])
        )
          throw new Error(
            `dashboard.basic_auth.${name} must be a non-empty string without control characters`,
          );
      if ((auth.username as string).includes(":"))
        throw new Error(
          "dashboard.basic_auth.username must not contain a colon",
        );
    }
  }
  if (root.llm !== undefined) {
    const llm = record(root.llm, "llm");
    keys(llm, ["max_concurrent_requests", "request_timeout_seconds"], "llm");
    if (
      llm.max_concurrent_requests !== undefined &&
      llm.max_concurrent_requests !== null
    )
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
      keys(role, ["model", "thinkingLevel", "compaction"], `roles.${name}`);
      if (role.compaction !== undefined)
        validateCompaction(role.compaction, `roles.${name}.compaction`);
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
        throw new Error(
          `Invalid roles.${name}.thinkingLevel: expected off, minimal, low, medium, high, xhigh or max`,
        );
    }
  }
  return structuredClone(root) as ConfigInput;
}
export function mergeConfig(
  global: ConfigInput = {},
  project: ConfigInput = {},
): RuntimeConfig {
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
      worktree_gc: {
        enabled:
          project.worktree_gc?.enabled ??
          global.worktree_gc?.enabled ??
          DEFAULT_CONFIG.worktree_gc.enabled,
        keep_last:
          project.worktree_gc?.keep_last ??
          global.worktree_gc?.keep_last ??
          DEFAULT_CONFIG.worktree_gc.keep_last,
      },
      dashboard: {
        host:
          project.dashboard?.host ??
          global.dashboard?.host ??
          DEFAULT_CONFIG.dashboard.host,
        port:
          project.dashboard?.port ??
          global.dashboard?.port ??
          DEFAULT_CONFIG.dashboard.port,
        tls:
          project.dashboard?.tls !== undefined
            ? project.dashboard.tls
            : (global.dashboard?.tls ?? null),
        strict_host_check:
          project.dashboard?.strict_host_check ??
          global.dashboard?.strict_host_check ??
          DEFAULT_CONFIG.dashboard.strict_host_check,
        basic_auth:
          project.dashboard?.basic_auth !== undefined
            ? project.dashboard.basic_auth
            : (global.dashboard?.basic_auth ?? null),
      },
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
): Promise<RuntimeConfig> {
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
      throw new Error(
        `Cannot read ${scope} configuration ${file}. Details: ${errorMessage(error)}`,
        { cause: error },
      );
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

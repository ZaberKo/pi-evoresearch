import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  createAgentSessionServices,
  DefaultPackageManager,
  SettingsManager,
  type ExtensionFactory,
  type ModelRuntime,
  type CompactionSettings,
} from "@earendil-works/pi-coding-agent";

export function subagentExtensionPaths(): string[] {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("@tintinweb/pi-subagents/package.json");
  const manifest = JSON.parse(readFileSync(packagePath, "utf8")) as {
    pi?: { extensions?: unknown };
  };
  const entries = manifest.pi?.extensions;
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.some((e) => typeof e !== "string")
  )
    throw new Error("pi-subagents has no public Pi extension manifest.");
  return entries.map((e) =>
    realpathSync(join(dirname(packagePath), e as string)),
  );
}
function owningPackage(path: string): string | undefined {
  let directory = dirname(path);
  while (true) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      ) as { name?: string };
      if (pkg.name) return pkg.name;
    } catch {
      /* Continue upwards to the package root. */
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Keep Pi's native global/project merge and save behavior, but write only to memory.
 * Framework compaction lives in the project layer so native save() cannot erase it.
 */
export function sessionSettings(persisted: SettingsManager) {
  const project = persisted.getProjectSettings();
  const storage = new Map<string, string>([
    ["global", JSON.stringify(persisted.getGlobalSettings())],
    ["project", JSON.stringify(project)],
  ]);
  const manager = SettingsManager.fromStorage({
    withLock(scope, update) {
      const next = update(storage.get(scope));
      if (next !== undefined) storage.set(scope, next);
    },
  });
  return {
    manager,
    async setCompaction(compaction: CompactionSettings) {
      await manager.flush();
      storage.set(
        "project",
        JSON.stringify({
          ...manager.getProjectSettings(),
          compaction: {
            ...manager.getProjectSettings().compaction,
            ...compaction,
          },
        }),
      );
      await manager.reload();
    },
  };
}

/** Discovery uses the user's project root, even for roles executing in worktrees. */
export async function researchServices(options: {
  configRoot: string;
  agentDir: string;
  persistedSettings: SettingsManager;
  modelRuntime: ModelRuntime;
  extensionFactories: ExtensionFactory[];
  additionalExtensionPaths?: string[];
  systemInstructions?: string;
}) {
  const { agentDir, persistedSettings } = options;
  // Deduplicate before factories execute: extensionsOverride runs too late.
  const packages = new DefaultPackageManager({
    cwd: options.configRoot,
    agentDir,
    settingsManager: persistedSettings,
  });
  const discovered = await packages.resolve();
  const additional = await packages.resolveExtensionSources(
    options.additionalExtensionPaths ?? [],
    { temporary: true },
  );
  const extensionPaths = new Set(subagentExtensionPaths());
  for (const resource of [...additional.extensions, ...discovered.extensions]) {
    if (!resource.enabled) continue;
    let path = resource.path;
    try {
      path = realpathSync(path);
    } catch {
      /* Pi reports missing resources. */
    }
    if (owningPackage(path) !== "@tintinweb/pi-subagents")
      extensionPaths.add(path);
  }
  const services = await createAgentSessionServices({
    cwd: options.configRoot,
    agentDir,
    settingsManager: persistedSettings,
    modelRuntime: options.modelRuntime,
    resourceLoaderOptions: {
      noExtensions: true,
      additionalExtensionPaths: [...extensionPaths],
      additionalSkillPaths: additional.skills
        .filter((r) => r.enabled)
        .map((r) => r.path),
      additionalPromptTemplatePaths: additional.prompts
        .filter((r) => r.enabled)
        .map((r) => r.path),
      additionalThemePaths: additional.themes
        .filter((r) => r.enabled)
        .map((r) => r.path),
      extensionFactories: options.extensionFactories,
      ...(options.systemInstructions
        ? {
            appendSystemPromptOverride: (base: string[]) => [
              ...base,
              options.systemInstructions!,
            ],
          }
        : {}),
    },
  });
  const errors = [
    ...services.resourceLoader
      .getExtensions()
      .errors.map((e) => e.path + ": " + e.error),
    ...services.diagnostics
      .filter((d) => d.type === "error")
      .map((d) => d.message),
  ];
  if (errors.length)
    throw new Error("Pi extension loading failed: " + errors.join("; "));
  return services;
}

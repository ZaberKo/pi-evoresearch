import { createJiti } from "jiti";
import { getHostModules } from "./host-modules.js";
import { mergeCompaction } from "../config/index.js";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createAgentSessionServices,
  createToolSearchExtension,
  DefaultPackageManager,
  SettingsManager,
  type ExtensionFactory,
  type ModelRuntime,
  type CompactionSettings,
} from "@earendil-works/pi-coding-agent";

export interface SubagentsInstallation {
  root: string;
  entry: string;
  version: string;
}
function owningPackage(path: string) {
  let directory = dirname(path);
  while (true) {
    try {
      const pkg = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      );
      if (pkg.name)
        return { root: directory, name: pkg.name, version: pkg.version };
    } catch {
      /* Continue upwards to the package root. */
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
function enabledPaths(
  resources: { path: string; enabled: boolean }[],
): string[] {
  return [
    ...new Set(
      resources
        .filter((r) => r.enabled)
        .map((r) => {
          try {
            return realpathSync(r.path);
          } catch {
            return r.path;
          }
        }),
    ),
  ];
}

/** Resolve the same enabled installation and resource filters as Pi itself.
 * A development dependency is never an implicit runtime installation.
 */
export async function discoverResearchResources(options: {
  configRoot: string;
  agentDir: string;
  persistedSettings: SettingsManager;
  additionalExtensionPaths?: string[];
}) {
  const packages = new DefaultPackageManager({
    cwd: options.configRoot,
    agentDir: options.agentDir,
    settingsManager: options.persistedSettings,
  });
  const discovered = await packages.resolve();
  const additional = await packages.resolveExtensionSources(
    options.additionalExtensionPaths ?? [],
    { temporary: true },
  );
  const extensions = enabledPaths([
    ...additional.extensions,
    ...discovered.extensions,
  ]);
  const installations: SubagentsInstallation[] = [];
  for (const entry of extensions) {
    const pkg = owningPackage(entry);
    if (pkg?.name === "pi-subagents")
      installations.push({ root: pkg.root, entry, version: pkg.version });
  }
  if (!installations.length)
    throw new Error(
      "Research requires the enabled nicobailon/pi-subagents Pi extension. Install it with `pi install npm:pi-subagents` and enable it in Pi settings.",
    );
  if (installations.length !== 1)
    throw new Error(
      "Multiple pi-subagents extension entries are enabled: " +
        installations.map((p) => p.entry).join(", ") +
        ". Enable one installation in Pi settings.",
    );
  const subagents = installations[0]!;
  return {
    subagents,
    extensions: extensions.filter((path) => path !== subagents.entry),
    skills: enabledPaths([...discovered.skills, ...additional.skills]),
    prompts: enabledPaths([...discovered.prompts, ...additional.prompts]),
    themes: enabledPaths([...discovered.themes, ...additional.themes]),
  };
}

/** Preserve Pi's settings merge and trust while keeping role changes in memory. */
export function sessionSettings(
  persisted: SettingsManager,
  compaction?: CompactionSettings,
): SettingsManager {
  const projectTrusted = persisted.isProjectTrusted();
  const global = persisted.getGlobalSettings();
  const project = persisted.getProjectSettings();
  if (compaction) {
    const layer = projectTrusted ? project : global;
    layer.compaction = mergeCompaction(layer.compaction, compaction);
  }
  const storage = new Map<string, string>([
    ["global", JSON.stringify(global)],
    ["project", JSON.stringify(project)],
  ]);
  return SettingsManager.fromStorage(
    {
      withLock(scope, update) {
        const next = update(storage.get(scope));
        if (next !== undefined) storage.set(scope, next);
      },
    },
    { projectTrusted },
  );
}

/** Discovery uses the user's project root, even for roles executing in worktrees. */
export async function researchServices(options: {
  configRoot: string;
  agentDir: string;
  persistedSettings: SettingsManager;
  modelRuntime: ModelRuntime;
  extensionFactories: ExtensionFactory[];
  subagentFactory: ExtensionFactory;
  resources: Awaited<ReturnType<typeof discoverResearchResources>>;
  systemInstructions?: string;
}) {
  const { agentDir, persistedSettings } = options;
  const resources = options.resources;
  const host = getHostModules();
  // Each framework role owns a process. The loader keeps Pi SDK imports and
  // public extension aliases consistent; process boundaries isolate globals.
  const aliases = { ...host.aliases };
  const modules = { ...host.modules };
  // These are Pi's current public extension aliases, including its bundled SDK.
  for (const [name, module] of Object.entries(host.modules)) {
    const alias = name.startsWith("@earendil-works/")
      ? name.replace("@earendil-works/", "@mariozechner/")
      : name === "typebox" || name.startsWith("typebox/")
        ? "@sinclair/" + name
        : null;
    if (!alias) continue;
    modules[alias] = module;
    if (host.aliases[name]) aliases[alias] = host.aliases[name]!;
  }
  const aiModels = aliases["@earendil-works/pi-ai/models"];
  if (aiModels) {
    // Exact imports use the virtual modules. Resolve other public subpaths
    // from pi-ai itself, since the compatibility view can live in coding-agent.
    const aiDirectory = dirname(aiModels);
    aliases["@earendil-works/pi-ai"] = aiDirectory;
    aliases["@mariozechner/pi-ai"] = aiDirectory;
  }
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    virtualModules: modules,
    alias: aliases,
  });
  const extensionFactories = resources.extensions.map((path) => ({
    name: path,
    factory: async (pi: Parameters<ExtensionFactory>[0]) => {
      const factory = await loader.import<ExtensionFactory>(path, {
        default: true,
      });
      if (typeof factory !== "function")
        throw new Error("Extension must export a factory: " + path);
      await factory(pi);
    },
  }));
  const services = await createAgentSessionServices({
    cwd: options.configRoot,
    agentDir,
    settingsManager: persistedSettings,
    modelRuntime: options.modelRuntime,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      additionalExtensionPaths: [],
      additionalSkillPaths: resources.skills,
      additionalPromptTemplatePaths: resources.prompts,
      noThemes: true,
      additionalThemePaths: resources.themes,
      extensionFactories: [
        ...extensionFactories,
        // pi-subagents activates tool_search instead of declaring its deferred tools.
        {
          name: "builtin:tool-search",
          factory: createToolSearchExtension(),
          replaceable: true,
        },
        options.subagentFactory,
        ...options.extensionFactories,
      ],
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

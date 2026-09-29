import { createPackageLoader } from "../delegation/package-loader.js";
import { createJiti } from "jiti";
import { getHostModules } from "./host-modules.js";
import { mergeCompaction } from "../config/index.js";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createAgentSessionServices,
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

/** Keep Pi's native global/project merge and save behavior, but write only to memory.
 * Role overrides live in the project layer without changing persisted Pi settings.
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
          compaction: mergeCompaction(
            manager.getProjectSettings().compaction,
            compaction,
          ),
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
  subagentFactory: ExtensionFactory;
  resources: Awaited<ReturnType<typeof discoverResearchResources>>;
  systemInstructions?: string;
}) {
  const { agentDir, persistedSettings } = options;
  const resources = options.resources;
  const host = getHostModules();
  // Give Jiti-transformed extensions session-local module state. This is not
  // complete isolation: native ESM/CJS imports can still share Node's cache,
  // even with moduleCache/tryNative disabled. See docs/cn/UI.md.
  const aliases = { ...host.aliases };
  const ai = aliases["@earendil-works/pi-ai/compat"];
  if (ai) {
    // Pi-ai publishes these subpaths. A root-to-file alias alone incorrectly
    // rewrites e.g. utils/transcript to compat.js/utils/transcript.
    for (const directory of ["utils", "api", "providers"])
      aliases["@earendil-works/pi-ai/" + directory] = join(
        dirname(ai),
        directory,
      );
  }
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
  for (const directory of ["utils", "api", "providers"]) {
    const path = aliases["@earendil-works/pi-ai/" + directory];
    if (path) aliases["@mariozechner/pi-ai/" + directory] = path;
  }
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    virtualModules: modules,
    alias: aliases,
  });
  const packageLoaders = new Map<
    string,
    ReturnType<typeof createPackageLoader>
  >();
  const disposeExtensionModules = () => {
    for (const moduleLoader of packageLoaders.values()) moduleLoader.dispose();
    packageLoaders.clear();
  };
  const isolatedFactories = resources.extensions.map((path) => ({
    name: path,
    factory: async (pi: Parameters<ExtensionFactory>[0]) => {
      const entry = realpathSync(path);
      const pkg = owningPackage(entry);
      let factory: ExtensionFactory;
      if (pkg?.name === "pi-web-access") {
        // TODO: Replace this package-specific isolation with a more elegant
        // session-scoped extension loading API when available. This separates
        // module state, not process globals (notably web-access's proxy fetch).
        let moduleLoader = packageLoaders.get(pkg.root);
        if (!moduleLoader) {
          moduleLoader = createPackageLoader(pkg.root, aliases);
          packageLoaders.set(pkg.root, moduleLoader);
        }
        factory = (
          await moduleLoader.load<{ default: ExtensionFactory }>(entry)
        ).default;
      } else {
        factory = await loader.import<ExtensionFactory>(path, {
          default: true,
        });
      }
      if (typeof factory !== "function")
        throw new Error("Extension must export a factory: " + path);
      await factory(pi);
    },
  }));
  try {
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
          ...isolatedFactories,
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
    return { ...services, disposeExtensionModules };
  } catch (error) {
    disposeExtensionModules();
    throw error;
  }
}

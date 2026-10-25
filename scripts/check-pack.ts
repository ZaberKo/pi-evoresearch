import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtemp,
  rm,
  readdir,
  mkdir,
  writeFile,
  readFile,
  realpath,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
const exec = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "evoresearch-pack-"));
try {
  await exec("pnpm", ["pack", "--pack-destination", directory], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const archive = (await readdir(directory)).find((name) =>
    name.endsWith(".tgz"),
  );
  if (!archive) throw new Error("No package archive");
  const entries = (
    await exec("tar", ["-tzf", join(directory, archive)], {
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout.split("\n");
  for (const required of [
    "package/extensions/runtime.ts",
    "package/dist/pi/host-modules.js",
    "package/dist/delegation/package-loader.js",
    "package/dist/evaluation/baseline.js",
    "package/dist/task/spec.js",
    "package/dist/host.js",
    "package/dist/store/schema.js",
    "package/dist/store/bootstrap.js",
    "package/dist/runner/main.js",
    ...["researcher", "worker", "reviewer"].map(
      (role) => "package/dist/roles/instructions/" + role + ".md",
    ),
    "package/dist/roles/agents/research-explorer.md",
    "package/dist/supervisor/main.js",
    "package/dist/supervisor/detached.js",
    "package/dist/supervisor/daemon.js",
    "package/dist/process/spawn.js",
    "package/dist/process/bootstrap.js",
    "package/dist/runner/process-entry.js",
    "package/dist/runner/process.js",
    "package/dist/runner/process-session.js",
    "package/dist/supervisor/recovery.js",
    "package/dist/supervisor/processes.js",
    "package/dist/supervisor/run-record.js",
    "package/dist/supervisor/project.js",
    "package/dist/supervisor/researcher-context.js",
    "package/dist/resources/process-guard.js",
    "package/dist/resources/process-guard-main.js",
    "package/dist/resources/windows-job.js",
    "package/dist/web/index.html",
    "package/extensions/evoresearch.ts",
    "package/skills/prepare-evoresearch/SKILL.md",
    "package/skills/prepare-evoresearch/assets/research_template.md",
    "package/skills/prepare-evoresearch/assets/research_spec_example.json",
    "package/skills/prepare-evoresearch/assets/config.jsonc",
    "package/skills/create-evoresearch-domain/SKILL.md",
    "package/skills/create-evoresearch-domain/assets/PREPARE_template.md",
  ])
    if (!entries.includes(required))
      throw new Error("Missing packed runtime resource: " + required);
  for (const path of entries) {
    if (
      !path.startsWith("package/dist/") ||
      path.startsWith("package/dist/web/") ||
      path.endsWith("/")
    )
      continue;
    const source = path
      .slice("package/dist/".length)
      .replace(/\.(?:js(?:\.map)?|d\.ts)$/, ".ts");
    if (source.startsWith("dev/"))
      throw new Error("Development runtime leaked into the package: " + path);
    try {
      await access(new URL("../src/" + source, import.meta.url));
    } catch {
      throw new Error("Packed runtime has no current source: " + path);
    }
  }
  if (
    entries.some((path) =>
      /^package\/(tmp|web|tests|src|examples|\.git)\//.test(path),
    )
  )
    throw new Error("Development files leaked into the package");
  const manifest = JSON.parse(
    (
      await exec("tar", [
        "-xOzf",
        join(directory, archive),
        "package/package.json",
      ])
    ).stdout,
  );
  if (
    manifest.dependencies?.["pi-subagents"] ||
    manifest.bundledDependencies?.includes("pi-subagents") ||
    manifest.pnpm?.patchedDependencies
  )
    throw new Error(
      "The release must reuse an independently installed pi-subagents, without bundling or patches",
    );
  if (
    entries.some(
      (path) =>
        path.startsWith("package/patches/") ||
        path.startsWith("package/node_modules/pi-subagents/"),
    )
  )
    throw new Error("An upstream copy or patch leaked into the package");
  if (manifest.bin)
    throw new Error("A standalone research CLI leaked into the package");
  const core = [
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-tui",
    "typebox",
  ];
  for (const name of core) {
    if (
      manifest.dependencies?.[name] ||
      !manifest.peerDependencies?.[name] ||
      !manifest.peerDependenciesMeta?.[name]?.optional
    )
      throw new Error(
        "Core module must be supplied by Pi without automatic peer installation: " +
          name,
      );
  }
  const consumer = join(directory, "consumer");
  await mkdir(consumer);
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "evoresearch-package-probe",
      private: true,
      type: "module",
      dependencies: { "pi-evoresearch": "file:" + join(directory, archive) },
    }),
  );
  // pnpm 11+ reads build approval from the workspace configuration, not package.json.
  await writeFile(
    join(consumer, "pnpm-workspace.yaml"),
    "allowBuilds:\n  better-sqlite3: true\n",
  );
  await exec("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  await exec("pnpm", ["rebuild", "better-sqlite3"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  // Install the plugin in a separate Pi package location, without Pi peer
  // dependencies. This cannot accidentally resolve via the consumer package.
  const plugin = join(directory, "installed-pi-plugin");
  await mkdir(plugin);
  await writeFile(
    join(plugin, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: {
        "pi-subagents": manifest.devDependencies["pi-subagents"],
      },
    }),
  );
  await exec(
    "pnpm",
    [
      "install",
      "--ignore-scripts",
      "--prefer-offline",
      "--config.auto-install-peers=false",
    ],
    { cwd: plugin, maxBuffer: 4 * 1024 * 1024 },
  );
  const installedSubagents = join(plugin, "node_modules", "pi-subagents");
  const host = join(directory, "pi-host");
  await mkdir(host);
  const resolver = createJiti(import.meta.url);
  const hostDependencies: Record<string, string> = {};
  // Test the versions resolved by this checkout's pnpm lock, without hard-coded pins.
  for (const name of core) {
    let root = dirname(fileURLToPath(resolver.esmResolve(name)));
    while (true) {
      try {
        const pkg = JSON.parse(
          await readFile(join(root, "package.json"), "utf8"),
        );
        if (pkg.name === name) {
          hostDependencies[name] = pkg.version;
          break;
        }
      } catch {
        /* Find this installed package's manifest. */
      }
      const parent = dirname(root);
      if (parent === root)
        throw new Error("Cannot find installed core manifest: " + name);
      root = parent;
    }
  }
  await writeFile(
    join(host, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: hostDependencies,
    }),
  );
  await exec("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], {
    cwd: host,
    maxBuffer: 4 * 1024 * 1024,
  });
  const packageRoot = await realpath(
    join(consumer, "node_modules", "pi-evoresearch"),
  );
  // The extension must not be able to find a local Pi peer, including through
  // pnpm's internal dependency layout. Runtime tests below enter via Pi instead.
  const noPeersProbe = join(packageRoot, ".verify-no-peers.mjs");
  await writeFile(
    noPeersProbe,
    `import assert from "node:assert/strict"; for (const name of ${JSON.stringify(core)}) assert.throws(() => import.meta.resolve(name), /Cannot find package/);`,
  );
  await exec(process.execPath, [noPeersProbe], { cwd: consumer });
  const probe = join(host, "probe-extension.ts");
  await writeFile(
    probe,
    `
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runtimeLoader } from ${JSON.stringify(join(packageRoot, "extensions/runtime.ts"))};
import { AgentSession, ModelRuntime, SettingsManager, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
export default function(pi) {
  pi.registerCommand("package-probe", {description: "Verify installed package", handler: async () => {
const load = await runtimeLoader();
const packageRoot = ${JSON.stringify(packageRoot)};
const entry = pathToFileURL(join(packageRoot, "dist/index.js"));
const { Store } = await load.import(new URL("./store/index.js", entry).href);
const store = new Store(join(process.cwd(), "probe.sqlite"));
store.setMetadata("package_probe", { ok: true });
assert.deepEqual(store.metadata("package_probe"), { ok: true });
store.close();
// The installed extension has no local Pi peers. Its child bootstrap must still
// load the host's exact SDK, then report a normal role-level validation error.
const { launchRoleProcess } = await load.import(new URL("./runner/process.js", entry).href);
let rolePid;
const child = await launchRoleProcess({
  role: "researcher", dbPath: join(process.cwd(), "probe.sqlite"),
  researchId: "missingfixture", token: "fixture", nonce: "fixture",
}, {
  directory: process.cwd(), signal: new AbortController().signal,
  registered(pid) { rolePid = pid; },
});
assert.ok(rolePid && rolePid !== process.pid, "Packed role must have an independent PID");
await assert.rejects(child.done, /Unknown research/);
const { roleInstructions } = await load.import(new URL("./roles/prompts.js", entry).href);
for (const role of ["researcher", "worker", "reviewer"])
  assert.ok(new RegExp("^# " + role + "$", "im").test(roleInstructions(role)), "Missing installed role prompt: " + role);
assert.ok((await readFile(join(packageRoot, "dist/roles/agents/research-explorer.md"), "utf8")).includes("name: research-explorer"), "Missing research explorer definition");
const { parseResearchSpec } = await load.import(new URL("./task/spec.js", entry).href);
const researchSpecFile = join(packageRoot, "skills/prepare-evoresearch/assets/research_spec_example.json");
assert.equal(parseResearchSpec(await readFile(researchSpecFile, "utf8"), researchSpecFile).primary[1].direction, "min");
const subagentsRoot = ${JSON.stringify(installedSubagents)};
const subagentsManifest = JSON.parse(await readFile(join(subagentsRoot, "package.json"), "utf8"));
assert.equal(subagentsManifest.name, "pi-subagents");
assert.equal(subagentsManifest.repository.url, "git+https://github.com/nicobailon/pi-subagents.git");
const { discoverResearchResources } = await load.import(new URL("./pi/resources.js", entry).href);
const { createResearchSession } = await load.import(new URL("./pi/session.js", entry).href);
const { mergeConfig } = await load.import(new URL("./config/index.js", entry).href);
const agentDir = join(process.cwd(), "isolated-pi-agent");
await mkdir(agentDir, {recursive: true});
await assert.rejects(discoverResearchResources({configRoot: process.cwd(), agentDir, persistedSettings: SettingsManager.inMemory({})}), /pi install npm:pi-subagents/);
await writeFile(join(agentDir, "settings.json"), JSON.stringify({packages: [subagentsRoot]}));
await mkdir(join(agentDir, "extensions"), {recursive: true});
await writeFile(join(agentDir, "extensions", "model-alias-probe.js"), [
  'import { clampThinkingLevel } from "@earendil-works/pi-ai/models";',
  'import { clampThinkingLevel as legacyClamp } from "@mariozechner/pi-ai/models";',
  'export default function() {',
  '  if (typeof clampThinkingLevel !== "function" || clampThinkingLevel !== legacyClamp)',
  '    throw new Error("Model aliases must share the host Pi module");',
  '}',
].join("\\n"));
const { bindRuntime, withRuntimeScope } = await load.import(new URL("./delegation/runtime-bridge.js", entry).href);
const { AssistantActivity } = await load.import(new URL("./delegation/activity.js", entry).href);
for (const background of [false, true]) {
  let childCalled = false, queryCalls = 0, launched = false;
  const fake = fauxProvider({provider: "pack-probe", models: [{id: "test"}], tokensPerSecond: Infinity});
  fake.setResponses(Array.from({length: 12}, () => context => {
    if (getCurrentSystemPrompt(context.messages).includes("You answer one investigation question for the Researcher")) {
      childCalled = true;
      return fauxAssistantMessage(queryCalls ? "independently installed child completed" : [fauxToolCall("get_worker", {})]);
    }
    if (!launched) {
      launched = true;
      return fauxAssistantMessage([fauxToolCall("subagent", {agent: "research-explorer", task: "Inspect the assigned files.", async: background, mission: false})]);
    }
    return fauxAssistantMessage("parent completed");
  }));
  const runtime = await ModelRuntime.create({modelsPath: null, authPath: join(agentDir, "auth.json"), refreshOnCreate: false});
  runtime.registerNativeProvider(fake.provider);
  const config = mergeConfig().effective;
  config.roles.researcher = {model: "pack-probe/test", thinkingLevel: "off"};
  const scope = "pack-probe-" + background;
  const unbind = bindRuntime(scope, {providers: [fake.provider], queryTools: ["get_worker", "list_completed_workers", "get_result_frontier"].map(name => ({
    name, label: name, description: "Package probe query", parameters: {type: "object", properties: {}},
    async execute() {queryCalls++; return {content: [{type: "text", text: "package evidence"}], details: {}};}
  }))});
  let manager;
  const activity = new AssistantActivity(() => manager);
  const handle = await withRuntimeScope(scope, () => createResearchSession({role: "researcher", cwd: process.cwd(), configRoot: process.cwd(), agentDir, config, task: {}, initialPrompt: "", modelRuntime: runtime, activity}));
  assert.ok(handle.session instanceof AgentSession, "Research must use the host Pi AgentSession class");
  manager = handle.manager;
  try {
    let output = "";
    handle.session.subscribe(event => {if (event.type === "tool_execution_end") output += JSON.stringify(event.result);});
    await handle.session.prompt("Delegate an inspection.");
    const deadline = performance.now() + 20000;
    while ((!queryCalls || !activity.ready(handle.session.isIdle)) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(childCalled && queryCalls > 0, "Installed child must use the owner bridge (background=" + background + "): " + output);
    assert.ok(activity.ready(handle.session.isIdle), "Child completion must reach the owner");
    if (background) assert.ok(manager.getBranch().some(e => e.type === "custom_message" && e.customType === "subagent-notify"));
  } finally {await handle.dispose(); unbind();}
}

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: join(process.cwd(), "isolated-pi-agent"),
  settingsManager: SettingsManager.inMemory({ packages: [packageRoot, subagentsRoot] }),
  noExtensions: true,
  noThemes: true,
});
await loader.reload();
const expected = await realpath(join(packageRoot, "skills/prepare-evoresearch/SKILL.md"));
const { skills, diagnostics } = loader.getSkills();
const matches = skills.filter((skill) => skill.name === "prepare-evoresearch");
assert.equal(matches.length, 1, "Manifest must expose the preparation skill exactly once");
assert.equal(await realpath(matches[0].filePath), expected, "Skill must come from the installed package");
assert.ok(matches[0].description.trim(), "Native skill discovery requires a description");
assert.equal(diagnostics.filter((item) => item.path && item.path.startsWith(packageRoot)).length, 0, "Packaged skill must have no discovery diagnostics");
const delegationSkills = skills.filter(skill => skill.name === "pi-subagents");
assert.equal(delegationSkills.length, 1, "Installed Subagent package must expose its native skill");
assert.equal(await realpath(delegationSkills[0].filePath), await realpath(join(subagentsRoot, "skills/pi-subagents/SKILL.md")), "Delegation skill must come from the independently installed package");
assert.ok(loader.getPrompts().prompts.some(prompt => prompt.name === "parallel-research"), "Installed Subagent prompt templates must be discoverable");
for (const relative of ["assets/research_template.md", "assets/research_spec_example.json", "assets/config.jsonc"])
  assert.ok((await readFile(join(matches[0].baseDir, relative), "utf8")).trim(), "Missing installed skill resource: " + relative);
await writeFile(join(process.cwd(), "probe-completed"), "ok");
  }});
}
`,
  );
  const hostProbe = join(host, "probe.mjs");
  await writeFile(
    hostProbe,
    `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SettingsManager, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai";
const cwd = process.cwd(), agentDir = join(cwd, "host-agent");
const settings = SettingsManager.inMemory({packages: [${JSON.stringify(packageRoot)}, ${JSON.stringify(installedSubagents)}]});
const loader = new DefaultResourceLoader({cwd, agentDir, settingsManager: settings, additionalExtensionPaths: [${JSON.stringify(probe)}]});
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
const fake = fauxProvider({provider: "host", models: [{id: "test"}]});
const runtime = await ModelRuntime.create({modelsPath: null, authPath: join(agentDir, "auth.json"), refreshOnCreate: false});
runtime.registerNativeProvider(fake.provider);
const {session} = await createAgentSession({cwd, agentDir, resourceLoader: loader, settingsManager: settings, modelRuntime: runtime, model: fake.getModel(), sessionManager: SessionManager.inMemory(cwd)});
try {
  const extensionErrors = [];
  await session.bindExtensions({onError: error => extensionErrors.push(error)});
  assert.ok(session.extensionRunner.getRegisteredCommands().some(c => c.name === "evoresearch"), "Installed Pi command must load");
  await session.prompt("/package-probe");
  assert.deepEqual(extensionErrors, []);
  assert.equal(await readFile(join(cwd, "probe-completed"), "utf8"), "ok");
} finally {await session.extensionRunner?.emit({type: "session_shutdown", reason: "quit"}); session.dispose();}
`,
  );
  await exec(process.execPath, [hostProbe], {
    cwd: host,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 90000,
  });
  process.stdout.write(
    "Packed extension has no local Pi SDK or standalone CLI. A separate Pi host loads it and runs foreground/background research helpers using host modules, queries and notifications. Skills, role instructions, SQLite and UI assets are present.\n",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  copyFile,
  mkdtemp,
  rm,
  readdir,
  mkdir,
  writeFile,
  readFile,
  realpath,
  access,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import assert from "node:assert/strict";
import { VERSION } from "@earendil-works/pi-coding-agent";

const exec = promisify(execFile);

async function checkReleaseFiles(path: string, name: string) {
  const readEntry = async (file: string) =>
    (await exec("tar", ["-xOzf", path, "package/" + file])).stdout;
  const pkg = JSON.parse(await readEntry("package.json"));
  assert.equal(pkg.name, name);
  assert.ok(
    pkg.keywords.includes("pi-package"),
    name + " is missing pi-package",
  );
  // All packages share a version, even when only one has user-facing changes.
  const changelog = await readEntry("CHANGELOG.md");
  assert.match(
    changelog,
    /^## \[\d+\.\d+\.\d+\]$/m,
    "Missing version history for " + name,
  );
  if (process.env.RELEASE_TAG)
    assert.doesNotMatch(
      changelog,
      /^## \[Unreleased\]$/m,
      "Unreleased changes in " + name,
    );
  return pkg;
}

const directory = await mkdtemp(join(tmpdir(), "evoresearch-pack-"));
try {
  await exec("pnpm", ["pack", "--pack-destination", directory], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const archive = (await readdir(directory)).find((name) =>
    name.endsWith(".tgz"),
  );
  if (!archive) throw new Error("No package archive");
  const rootArchive = join(directory, archive);
  const entries = (
    await exec("tar", ["-tzf", rootArchive], {
      maxBuffer: 16 * 1024 * 1024,
    })
  ).stdout.split("\n");
  for (const required of [
    "package/extensions/runtime.ts",
    "package/dist/pi/host-modules.js",
    "package/extensions/subagents.ts",
    "package/dist/evaluation/baseline.js",
    "package/dist/task/spec.js",
    "package/dist/host.js",
    "package/dist/store/schema.js",
    "package/dist/store/bootstrap.js",
    "package/dist/store/migrate.js",
    "package/dist/store/migrations/v13.js",
    "package/dist/store/migrations/v14.js",
    "package/drizzle/0001_v11_to_v12.sql",
    "package/drizzle/0002_v12_to_v13.sql",
    "package/drizzle/0003_v13_to_v14.sql",
    "package/drizzle/0004_v14_to_v15.sql",
    "package/drizzle/0005_v15_to_v16.sql",
    "package/dist/runner/main.js",
    ...["researcher", "worker", "reviewer"].map(
      (role) => "package/dist/roles/instructions/" + role + ".md",
    ),
    "package/dist/roles/agents/research-explorer.md",
    "package/dist/supervisor/main.js",
    "package/dist/supervisor/pending-launches.js",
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
  const archives = [rootArchive];
  const manifest = await checkReleaseFiles(
    rootArchive,
    "@zaberchann/pi-evoresearch",
  );
  if (process.env.RELEASE_TAG) {
    assert.match(process.env.RELEASE_TAG, /^v\d+\.\d+\.\d+$/);
    assert.equal(process.env.RELEASE_TAG, "v" + manifest.version);
  }
  const overrides: string[] = [];
  for (const plugin of ["subagents", "background-bash"]) {
    const name = "@zaberchann/pi-" + plugin;
    assert.equal(manifest.dependencies[name], manifest.version);
    const folder = join(directory, plugin);
    await mkdir(folder);
    await exec(
      "pnpm",
      ["--filter", name, "pack", "--pack-destination", folder],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const tarball = (await readdir(folder)).find((path) =>
      path.endsWith(".tgz"),
    );
    assert.ok(tarball, "Missing package archive for " + name);
    const path = join(folder, tarball);
    archives.push(path);
    const pkg = await checkReleaseFiles(path, name);
    assert.equal(pkg.version, manifest.version);
    assert.deepEqual(pkg.pi.extensions, ["./dist/index.js"]);
    assert.ok(!pkg.dependencies?.[manifest.name]);
    overrides.push(
      "  " + JSON.stringify(name) + ": " + JSON.stringify("file:" + path),
    );
  }
  assert.ok(!manifest.dependencies["pi-subagents"]);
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
      dependencies: { [manifest.name]: "file:" + rootArchive },
    }),
  );
  // pnpm 11+ reads build approval from the workspace configuration, not package.json.
  await writeFile(
    join(consumer, "pnpm-workspace.yaml"),
    "allowBuilds:\n  better-sqlite3: true\noverrides:\n" +
      overrides.join("\n") +
      "\n",
  );
  await exec("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  await exec("pnpm", ["rebuild", "better-sqlite3"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  const host = join(directory, "pi-host");
  await mkdir(host);
  await writeFile(
    join(host, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@earendil-works/pi-coding-agent": VERSION },
    }),
  );
  const policy = await readFile("pnpm-workspace.yaml", "utf8");
  await writeFile(
    join(host, "pnpm-workspace.yaml"),
    policy.slice(policy.indexOf("minimumReleaseAgeExclude:")),
  );
  await exec("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], {
    cwd: host,
    maxBuffer: 4 * 1024 * 1024,
  });
  const packageRoot = await realpath(
    join(consumer, "node_modules", manifest.name),
  );
  // The extension must not be able to find a local Pi peer, including through
  // pnpm's internal dependency layout. Runtime tests below enter via Pi instead.
  const noPeersProbe = join(packageRoot, ".verify-no-peers.mjs");
  await writeFile(
    noPeersProbe,
    `import assert from "node:assert/strict"; for (const name of ${JSON.stringify(core)}) assert.throws(() => import.meta.resolve(name), /Cannot find package/);`,
  );
  await exec(process.execPath, [noPeersProbe], { cwd: consumer });
  // Run the packed migrations against the actual baseline rather than an
  // approximation made by deleting columns from the latest schema.
  const legacy = new Database(join(host, "probe.sqlite"));
  try {
    legacy.exec(
      await readFile(
        new URL("../drizzle/0000_baseline_v11.sql", import.meta.url),
        "utf8",
      ),
    );
    legacy.pragma("user_version=11");
  } finally {
    legacy.close();
  }
  const installed = createRequire(join(packageRoot, "package.json"));
  const pluginEntries = [
    "@zaberchann/pi-subagents",
    "@zaberchann/pi-background-bash",
  ].map((name) => installed.resolve(name));
  const probe = join(host, "probe-extension.ts");
  await writeFile(
    probe,
    `
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { runtimeLoader } from ${JSON.stringify(join(packageRoot, "extensions/runtime.ts"))};
import { AgentSession, ModelRuntime, SettingsManager, SessionManager, DefaultResourceLoader, createAgentSession } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
export default function(pi) {
  pi.registerProvider(fauxProvider({provider: "pack-host", models: [{id: "test"}]}).provider);
  pi.registerCommand("package-probe", {description: "Verify installed package", handler: async () => {
assert.ok(pi.getCommands().some(command => command.name === "evoresearch"), "Installed Pi command must load");
const load = await runtimeLoader();
const packageRoot = ${JSON.stringify(packageRoot)};
const entry = pathToFileURL(join(packageRoot, "dist/index.js"));
const { Store } = await load.import(new URL("./store/index.js", entry).href);
const { migrateDatabase } = await load.import(new URL("./store/migrate.js", entry).href);
const databasePath=join(process.cwd(), "probe.sqlite");
assert.equal((await migrateDatabase(databasePath)).status, "migrated");
const store = new Store(databasePath);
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
  async submit() { throw new Error("Unexpected request from invalid role"); },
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
for (const tool of ["subagent_spawn","subagent_wait","send_message","subagent_stop","subagent_status","background_bash","bash_job"])
  assert.equal(pi.getAllTools().filter(t=>t.name===tool).length,1,"Expected one registration for "+tool);
const { createResearchSession } = await load.import(new URL("./pi/session.js", entry).href);
const { mergeConfig } = await load.import(new URL("./config/index.js", entry).href);
const agentDir = join(process.cwd(), "isolated-pi-agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
await mkdir(agentDir, {recursive: true});
// Also exercise normal Pi sessions, outside the research role adapter.
for (const entries of [${JSON.stringify(pluginEntries)}, [join(packageRoot,"extensions/subagents.ts"), join(packageRoot,"extensions/evoresearch.ts")]]) {
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: process.cwd(), agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: entries,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const fake = fauxProvider({provider: "ordinary", models: [{id:"test"}], tokensPerSecond: Infinity});
  const modelRuntime = await ModelRuntime.create({modelsPath:null,authPath:join(agentDir,"auth.json"),refreshOnCreate:false});
  modelRuntime.registerNativeProvider(fake.provider);
  let started = false;
  fake.setResponses(Array.from({length:8},()=>context=>{
    const messages = JSON.stringify(context.messages);
    if (messages.includes("<subagent_context>")) {
      const result = context.messages.find(m=>m.role==="toolResult" && m.toolName==="background_bash");
      if (result) return fauxAssistantMessage(!result.isError && JSON.stringify(result.content).includes("Status: succeeded") ? "helper done" : "command failed " + JSON.stringify(result.content));
      return fauxAssistantMessage([fauxToolCall("background_bash",{command:"echo standalone", wait:10})]);
    }
    if (started) return fauxAssistantMessage("parent done");
    started = true;
    return fauxAssistantMessage([fauxToolCall("subagent_spawn",{description:"Smoke test",task:"Run a command"})]);
  }));
  const {session} = await createAgentSession({
    cwd:process.cwd(),agentDir,settingsManager,resourceLoader,modelRuntime,
    sessionManager: SessionManager.inMemory(),model:fake.getModel()
  });
  try {
    await session.bindExtensions({});
    await session.prompt("Delegate a shell command.");
    const deadline = performance.now()+8000;
    const completion = () => session.sessionManager.getBranch().find(e=>e.type==="custom_message" && e.customType==="subagent.completion");
    while (!completion() && performance.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
    assert.match(String(completion()?.content), /helper done/, JSON.stringify(session.messages));
    await session.waitForIdle();
  } finally {
    await session.extensionRunner.emit({type:"session_shutdown",reason:"quit"});
    session.dispose();
  }
}
await mkdir(join(agentDir, "extensions"), {recursive: true});
await writeFile(join(agentDir, "extensions", "model-alias-probe.js"), [
  'import { StringEnum, Type } from "@earendil-works/pi-ai";',
  'import { clampThinkingLevel } from "@earendil-works/pi-ai/models";',
  'import { clampThinkingLevel as legacyClamp } from "@mariozechner/pi-ai/models";',
  'import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";',
  'export default function() {',
  '  if (typeof clampThinkingLevel !== "function" || clampThinkingLevel !== legacyClamp)',
  '    throw new Error("Model aliases must share the host Pi module");',
  '  if (typeof getCurrentTools !== "function" || !Type.Object({ kind: StringEnum(["probe"]) }).properties.kind)',
  '    throw new Error("Pi extension schema and public subpath imports must work");',
  '}',
].join("\\n"));
await writeFile(join(agentDir, "extensions", "child-probe.js"), [
  'import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";',
  'export default function(pi) {',
  '  const fake = fauxProvider({provider: "pack-child", models: [{id: "test"}], tokensPerSecond: Infinity});',
  '  fake.setResponses([',
  '    fauxAssistantMessage([fauxToolCall("get_worker", {})]),',
  '    fauxAssistantMessage("child completed"),',
  '  ]);',
  '  pi.registerProvider(fake.provider);',
  '}',
].join("\\n"));
const { bindRuntime, withRuntimeScope } = await load.import(new URL("./delegation/runtime-bridge.js", entry).href);
const { AssistantActivity } = await load.import(new URL("./delegation/activity.js", entry).href);
for (const customModel of [false, true]) {
  let queryCalls = 0, launched = false;
  const fake = fauxProvider({provider: "pack-probe", models: [{id: "test"}], tokensPerSecond: Infinity});
  fake.setResponses(Array.from({length: 12}, () => context => {
    if (getCurrentSystemPrompt(context.messages).includes("You answer one investigation question for the Researcher")) {
      return fauxAssistantMessage(queryCalls ? "child completed" : [fauxToolCall("get_worker", {})]);
    }
    if (!launched) {
      launched = true;
      return fauxAssistantMessage([fauxToolCall("subagent_spawn", {agent_type: "research-explorer", description:"Inspect files", task: "Inspect the assigned files.", model: customModel ? "pack-child/test" : "pack-probe/test"})]);
    }
    return fauxAssistantMessage("parent completed");
  }));
  const runtime = await ModelRuntime.create({modelsPath: null, authPath: join(agentDir, "auth.json"), refreshOnCreate: false});
  runtime.registerNativeProvider(fake.provider);
  const config = mergeConfig().effective;
  config.roles.researcher = {model: "pack-probe/test", thinkingLevel: "off"};
  const scope = "pack-probe-" + customModel;
  const queryTools = ["get_worker", "list_workers", "get_result_frontier"].map(name => ({
    name, label: name, description: "Package probe query", parameters: {type: "object", properties: {}},
    async execute() {queryCalls++; return {content: [{type: "text", text: "package evidence"}], details: {}};}
  }));
  const unbind = bindRuntime(scope, {queryTools});
  const activity = new AssistantActivity();
  const handle = await withRuntimeScope(scope, () => createResearchSession({role: "researcher", cwd: process.cwd(), configRoot: process.cwd(), agentDir, config, task: {}, initialPrompt: "", modelRuntime: runtime, activity, customTools:queryTools}));
  assert.ok(handle.session instanceof AgentSession, "Research must use the host Pi AgentSession class");
  const manager = handle.manager;
  try {
    let output = "";
    handle.session.subscribe(event => {if (event.type === "tool_execution_end") output += JSON.stringify(event.result);});
    await handle.session.prompt("Delegate an inspection.");
    const deadline = performance.now() + 20000;
    while (!activity.ready(handle.session.isIdle) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(queryCalls > 0, "Installed child must use the owner bridge (custom model=" + customModel + "): " + output + JSON.stringify(manager.getBranch().filter(e=>e.type==="custom_message")));
    assert.ok(activity.ready(handle.session.isIdle), "Child completion must reach the owner");
    assert.ok(manager.getBranch().some(e => e.type === "custom_message" && e.customType === "subagent.completion"));
  } finally {await handle.dispose(); unbind();}
}

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: join(process.cwd(), "isolated-pi-agent"),
  settingsManager: SettingsManager.inMemory({ packages: [packageRoot] }),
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
for (const relative of ["assets/research_template.md", "assets/research_spec_example.json", "assets/config.jsonc"])
  assert.ok((await readFile(join(matches[0].baseDir, relative), "utf8")).trim(), "Missing installed skill resource: " + relative);
await writeFile(join(process.cwd(), "probe-completed"), "ok");
  }});
}
`,
  );
  const agentDir = join(host, "host-agent");
  await mkdir(agentDir);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [packageRoot],
      defaultProvider: "pack-host",
      defaultModel: "test",
    }),
  );
  const piPackage = join(
    host,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  const { bin } = JSON.parse(
    await readFile(join(piPackage, "package.json"), "utf8"),
  );
  const probeRun = exec(
    process.execPath,
    [
      join(piPackage, bin.pi),
      "--offline",
      "--no-approve",
      "-e",
      probe,
      "-p",
      "/package-probe",
    ],
    {
      cwd: host,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 90000,
    },
  );
  probeRun.child.stdin?.end();
  const result = await probeRun;
  assert.equal(
    await readFile(join(host, "probe-completed"), "utf8").catch(() => ""),
    "ok",
    result.stdout + result.stderr,
  );
  // Publish exactly the archives that passed the isolated Pi host probe.
  const output = process.env.EVORESEARCH_PACK_DIR;
  if (output) {
    await mkdir(output, { recursive: true });
    for (const path of archives)
      await copyFile(path, join(output, basename(path)));
  }
  process.stdout.write(
    "Packed extension has no local Pi SDK or standalone CLI. A separate Pi host loads it and runs in-process research helpers using host modules, queries and notifications. Skills, role instructions, SQLite and UI assets are present.\n",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

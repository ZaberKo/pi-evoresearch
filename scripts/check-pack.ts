import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readdir, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    "package/dist/cli.js",
    "package/dist/evaluation/baseline.js",
    "package/dist/task/spec.js",
    "package/dist/host.js",
    "package/dist/store/schema.js",
    "package/dist/store/bootstrap.js",
    "package/dist/runner/main.js",
    ...["researcher", "worker", "reviewer", "subagent"].map(
      (role) => "package/dist/roles/instructions/" + role + ".md",
    ),
    "package/dist/supervisor/main.js",
    "package/dist/supervisor/embedded.js",
    "package/dist/resources/process-guard.js",
    "package/dist/resources/process-guard-main.js",
    "package/dist/web/index.html",
    "package/extensions/evoresearch.ts",
    "package/examples/domain-preparation-guide/pytorch-training-optimization.md",
    "package/examples/evoresearch.config.jsonc",
    "package/skills/prepare-evoresearch/SKILL.md",
    "package/skills/prepare-evoresearch/assets/research_template.md",
    "package/skills/prepare-evoresearch/assets/domain-preparation-guide_template.md",
    "package/skills/prepare-evoresearch/assets/research_spec_example.json",
  ])
    if (!entries.includes(required))
      throw new Error("Missing packed runtime resource: " + required);
  if (
    entries.some((path) => /^package\/(tmp|web|tests|src|\.git)\//.test(path))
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
  if (manifest.dependencies?.["@tintinweb/pi-subagents"] !== "0.19.0")
    throw new Error("Subagents dependency is not pinned");
  const consumer = join(directory, "consumer");
  await mkdir(consumer);
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "evoresearch-package-probe",
      private: true,
      type: "module",
      pnpm: { onlyBuiltDependencies: ["better-sqlite3"] },
      dependencies: { "pi-evoresearch": "file:" + join(directory, archive) },
    }),
  );
  await exec("pnpm", ["install", "--ignore-scripts", "--prefer-offline"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  await exec("pnpm", ["rebuild", "better-sqlite3"], {
    cwd: consumer,
    maxBuffer: 4 * 1024 * 1024,
  });
  const probe = join(
    consumer,
    "node_modules",
    "pi-evoresearch",
    ".verify-package.mjs",
  );
  await writeFile(
    probe,
    `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

await import("pi-evoresearch");
const entry = import.meta.resolve("pi-evoresearch");
const packageRoot = dirname(dirname(fileURLToPath(entry)));
const { Store } = await import(new URL("./store/index.js", entry));
const store = new Store(join(process.cwd(), "probe.sqlite"));
store.setSetting("package_probe", { ok: true });
assert.deepEqual(store.setting("package_probe"), { ok: true });
store.close();
const { roleInstructions } = await import(new URL("./roles/prompts.js", entry));
for (const role of ["researcher", "worker", "reviewer"])
  assert.ok(new RegExp("^# " + role + "$", "im").test(roleInstructions(role)), "Missing installed role prompt: " + role);
assert.ok(roleInstructions("subagent").includes("list_completed_workers"), "Missing installed subagent instructions");
const { parseResearchSpec } = await import(new URL("./task/spec.js", entry));
const researchSpecFile = join(packageRoot, "skills/prepare-evoresearch/assets/research_spec_example.json");
assert.equal(parseResearchSpec(await readFile(researchSpecFile, "utf8"), researchSpecFile).primary[1].direction, "min");
const require = createRequire(entry);
assert.equal(require("@tintinweb/pi-subagents/package.json").version, "0.19.0");

const { DefaultResourceLoader, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: join(process.cwd(), "isolated-pi-agent"),
  settingsManager: SettingsManager.inMemory({ packages: [packageRoot] }),
  noExtensions: true,
  noPromptTemplates: true,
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
for (const relative of ["assets/research_template.md", "assets/research_spec_example.json", "assets/domain-preparation-guide_template.md"])
  assert.ok((await readFile(join(matches[0].baseDir, relative), "utf8")).trim(), "Missing installed skill resource: " + relative);
`,
  );
  await exec(process.execPath, [probe], {
    cwd: consumer,
    maxBuffer: 1024 * 1024,
  });
  const help = await exec(
    join(consumer, "node_modules/.bin/evoresearch"),
    ["help"],
    { cwd: consumer },
  );
  if (!help.stdout.includes("evoresearch start"))
    throw new Error("Installed executable is unavailable");
  process.stdout.write(
    "Packed runtime, role prompts, dashboard, extension and skill install in a clean pnpm project; CLI imports, native manifest skill discovery, template resources and pinned subagents resolution pass. Reference repositories are excluded.\n",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

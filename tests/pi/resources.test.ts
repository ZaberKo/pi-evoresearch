import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
  discoverResearchResources,
  sessionSettings,
} from "../../src/pi/resources.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(globalSettings: object, projectSettings = {}) {
  const root = mkdtempSync(join(tmpdir(), "evo-pi-resources-"));
  roots.push(root);
  const agentDir = join(root, "agent"),
    configRoot = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(join(configRoot, ".pi"), { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(globalSettings),
  );
  writeFileSync(
    join(configRoot, ".pi", "settings.json"),
    JSON.stringify(projectSettings),
  );
  return {
    root,
    agentDir,
    configRoot,
    persistedSettings: SettingsManager.create(configRoot, agentDir),
  };
}
it.each([
  "@zaberchann/pi-evoresearch",
  "pi-subagents",
  "@zaberchann/pi-subagents",
  "@zaberchann/pi-background-bash",
])("does not load %s twice in a research session", async (name) => {
  const f = fixture({});
  const other = join(f.root, "package");
  mkdirSync(other);
  writeFileSync(
    join(other, "package.json"),
    JSON.stringify({
      name,
      version: "0.1.0",
      pi: { extensions: ["./index.js"] },
    }),
  );
  writeFileSync(join(other, "index.js"), "export default () => {};");
  const extension = join(f.root, "extension.js");
  writeFileSync(extension, "export default () => {};");
  const resources = await discoverResearchResources({
    ...f,
    additionalExtensionPaths: [other, extension, extension],
  });
  expect(resources.extensions).toEqual([realpathSync(extension)]);
});

it("does not expose commands or skills from a legacy pi-subagents installation", async () => {
  const f = fixture({});
  const other = join(f.root, "legacy");
  mkdirSync(join(other, "delegate"), { recursive: true });
  writeFileSync(
    join(other, "package.json"),
    JSON.stringify({
      name: "pi-subagents",
      version: "0.91.0",
      pi: { prompts: ["./chain.md"], skills: ["./delegate"] },
    }),
  );
  writeFileSync(
    join(other, "delegate", "SKILL.md"),
    "---\nname: delegate\ndescription: Delegate tasks\n---\nUse subagent",
  );
  writeFileSync(join(other, "chain.md"), "Use subagent");
  const independent = join(f.agentDir, "prompts");
  mkdirSync(independent);
  writeFileSync(join(independent, "inspect.md"), "Inspect");
  const resources = await discoverResearchResources({
    ...f,
    additionalExtensionPaths: [other],
  });
  expect(resources.prompts).toEqual([
    realpathSync(join(independent, "inspect.md")),
  ]);
  expect(resources.skills).toEqual([]);
});

it("ignores project Pi resources when untrusted and retains explicit role settings", async () => {
  const f = fixture(
    { compaction: { enabled: false } },
    { compaction: { enabled: true, keepRecentTokens: 1000 } },
  );
  const extensions = join(f.configRoot, ".pi", "extensions");
  mkdirSync(extensions);
  writeFileSync(join(extensions, "project.js"), "export default () => {};");
  const persistedSettings = SettingsManager.create(f.configRoot, f.agentDir, {
    projectTrusted: false,
  });
  const resources = await discoverResearchResources({
    ...f,
    persistedSettings,
  });
  expect(resources.extensions).toEqual([]);
  const settings = sessionSettings(persistedSettings, { keepRecentTokens: 32 });
  await settings.reload();
  expect(settings.isProjectTrusted()).toBe(false);
  expect(settings.getCompactionSettings()).toMatchObject({
    enabled: false,
    keepRecentTokens: 32,
  });
});

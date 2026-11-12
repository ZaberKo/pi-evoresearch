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
import { subagentsPackagePath } from "../support/research-session.js";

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
it.each([{}, { packages: [{ source: subagentsPackagePath, extensions: [] }] }])(
  "requires an enabled Pi plugin and never falls back to the dev dependency (%j)",
  async (settings) => {
    await expect(discoverResearchResources(fixture(settings))).rejects.toThrow(
      "pi install npm:pi-subagents",
    );
  },
);
it("uses project package filters over global filters without re-enabling skills or prompts", async () => {
  const f = fixture(
    { packages: [subagentsPackagePath] },
    { packages: [{ source: subagentsPackagePath, skills: [], prompts: [] }] },
  );
  const resources = await discoverResearchResources(f);
  expect(resources.subagents.root).toBe(realpathSync(subagentsPackagePath));
  expect(resources.extensions).toEqual([]);
  expect(resources.skills).toEqual([]);
  expect(resources.prompts).toEqual([]);
});
it("ignores project Pi resources when untrusted and retains explicit role settings", async () => {
  const f = fixture(
    { packages: [subagentsPackagePath], compaction: { enabled: false } },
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
  expect(resources.subagents.root).toBe(realpathSync(subagentsPackagePath));
  const settings = sessionSettings(persistedSettings, { keepRecentTokens: 32 });
  await settings.reload();
  expect(settings.isProjectTrusted()).toBe(false);
  expect(settings.getCompactionSettings()).toMatchObject({
    enabled: false,
    keepRecentTokens: 32,
  });
});

it("deduplicates a package also supplied as a temporary extension", async () => {
  const f = fixture({ packages: [subagentsPackagePath] });
  const resources = await discoverResearchResources({
    ...f,
    additionalExtensionPaths: [subagentsPackagePath],
  });
  expect(resources.subagents.root).toBe(realpathSync(subagentsPackagePath));
  expect(resources.extensions).toEqual([]);
});
it("reports separately enabled conflicting copies instead of choosing one silently", async () => {
  const f = fixture({ packages: [subagentsPackagePath] });
  const other = join(f.root, "other-subagents");
  mkdirSync(other);
  writeFileSync(
    join(other, "package.json"),
    JSON.stringify({
      name: "pi-subagents",
      version: "0.69.0",
      pi: { extensions: ["./index.js"] },
    }),
  );
  writeFileSync(
    join(other, "index.js"),
    "export default function() {throw new Error('must not load');}",
  );
  await expect(
    discoverResearchResources({ ...f, additionalExtensionPaths: [other] }),
  ).rejects.toThrow("Multiple pi-subagents extension entries");
});

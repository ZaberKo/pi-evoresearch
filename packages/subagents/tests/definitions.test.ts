import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import {
  createContextRuntime,
  useContextDirectories,
} from "./fixtures/runtime.js";
import {
  configKey,
  loadDefinitions,
  parseAgentMarkdown,
  readSettings,
} from "../src/definitions.js";
import { createSubagentExtension } from "../src/index.js";
const temp = useContextDirectories("delegation-definitions-");

it("reads Pi settings with trusted per-project overrides and sensible defaults", () => {
  const cwd = temp(),
    agentDir = temp();
  expect(readSettings({})).toEqual({ maxDepth: 2, maxConcurrent: 8 });
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi/settings.json"),
    JSON.stringify({ [configKey]: { maxDepth: 1 } }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ [configKey]: { maxDepth: 3, maxConcurrent: 5 } }),
  );
  const settings = SettingsManager.create(cwd, agentDir, {
    projectTrusted: true,
  });
  expect(readSettings(settings.getSettings())).toEqual({
    maxDepth: 1,
    maxConcurrent: 5,
  });
  expect(() => readSettings({ [configKey]: { maxConcurrent: 0 } })).toThrow(
    /maxConcurrent/,
  );
  expect(() => readSettings({ [configKey]: { maxDepth: 1.5 } })).toThrow(
    /maxDepth/,
  );
});

const definition = (name: string, description: string) => `---
name: ${name}
description: ${description}
tools: read, bash
disallowedTools: [write, edit]
model: inherit
effort: high
---
Inspect the relevant code.`;

it("loads built-ins, user profiles, trusted project overrides and host definitions in order", () => {
  const cwd = temp(),
    agentDir = temp();
  const load = (trust: boolean) =>
    loadDefinitions(
      { cwd, isProjectTrusted: () => trust },
      { agentDir },
      vi.fn(),
    );
  expect(
    load(false)
      .map((a) => a.name)
      .sort(),
  ).toEqual(["explorer", "general", "reviewer"]);
  for (const [folder, description] of [
    [agentDir, "User"],
    [join(cwd, ".pi"), "Project"],
  ] as const) {
    mkdirSync(join(folder, "agents"), { recursive: true });
    writeFileSync(
      join(folder, "agents/custom.md"),
      definition("explorer", description),
    );
  }
  const find = (trust: boolean) =>
    load(trust).find((a) => a.name === "explorer");
  expect(find(false)?.description).toBe("User");
  expect(find(true)).toMatchObject({
    description: "Project",
    tools: ["read", "bash"],
    disallowedTools: ["write", "edit"],
    model: "inherit",
    effort: "high",
    systemPrompt: "Inspect the relevant code.",
  });
  expect(() => parseAgentMarkdown(definition("fork", "Override"))).toThrow(
    /reserved/,
  );
  const host = loadDefinitions(
    { cwd, isProjectTrusted: () => true },
    {
      agentDir,
      definitions: [parseAgentMarkdown(definition("explorer", "Host"))],
    },
    vi.fn(),
  );
  expect(host.find((a) => a.name === "explorer")?.description).toBe("Host");
});

it("advertises the actual presets and custom agent to the model on its first request", async () => {
  const cwd = temp(),
    agentDir = temp();
  mkdirSync(join(agentDir, "agents"));
  writeFileSync(
    join(agentDir, "agents/cases.md"),
    definition("edge-cases", "Find edge cases"),
  );
  const fake = fauxProvider({
    provider: "introspection",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const settingsManager = SettingsManager.inMemory();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [createSubagentExtension({ agentDir })],
  });
  await loader.reload();
  let description = "";
  fake.setResponses([
    (context) => {
      description =
        getCurrentTools(context.messages)?.find(
          (t) => t.name === "subagent_spawn",
        )?.description ?? "";
      return fauxAssistantMessage("ok");
    },
  ]);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: fake.getModel(),
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
    resourceLoader: loader,
  });
  try {
    await session.bindExtensions({});
    await session.prompt("Which agents are available?");
    expect(description).toContain("edge-cases: Find edge cases");
    expect(description).toContain("reviewer");
  } finally {
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
    session.dispose();
  }
});

it("accepts omitted or null effort and rejects the inherit string", () => {
  const parse = (field: string) =>
    parseAgentMarkdown(`---
name: custom
description: Custom agent
${field}
---
Inspect changes.`);
  expect(parse("").effort).toBeUndefined();
  expect(parse("effort: null").effort).toBeUndefined();
  expect(() => parse("effort: inherit")).toThrow("Unsupported effort");
});

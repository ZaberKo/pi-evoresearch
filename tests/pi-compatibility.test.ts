import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { subagentsPackagePath } from "./support/research-session.js";
import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createResearchSession } from "../src/pi/session.js";
import { mergeConfig } from "../src/config/index.js";
import type { TaskSpec } from "../src/protocol/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it.each(["researcher", "worker", "reviewer"] as const)(
  "%s discovers user/project skills and executes installed extension tools in its own cwd",
  async (role) => {
    const root = mkdtempSync(join(tmpdir(), "evo-pi-compatibility-"));
    roots.push(root);
    const agentDir = join(root, "agent"),
      project = join(root, "project"),
      cwd = join(root, role);
    mkdirSync(cwd, { recursive: true });
    const trace = join(root, "trace.jsonl");
    for (const [base, name] of [
      [agentDir, "global-probe"],
      [join(project, ".pi"), "project-probe"],
    ]) {
      const skill = join(base!, "skills", name!);
      mkdirSync(skill, { recursive: true });
      writeFileSync(
        join(skill, "SKILL.md"),
        `---\nname: ${name}\ndescription: Compatibility probe\n---\nUse ${name} evidence.\n`,
      );
      mkdirSync(join(base!, "prompts"), { recursive: true });
      writeFileSync(
        join(base!, "prompts", name! + ".md"),
        `---\ndescription: Compatibility prompt\n---\nUse ${name} template.\n`,
      );
      const sharedSkill = join(base!, "skills", "shared-probe");
      mkdirSync(sharedSkill);
      writeFileSync(
        join(sharedSkill, "SKILL.md"),
        `---\nname: shared-probe\ndescription: ${name} wins\n---\nScope precedence probe.\n`,
      );
      writeFileSync(
        join(base!, "prompts", "shared-probe.md"),
        `---\ndescription: Scope precedence probe\n---\n${name} wins.\n`,
      );
      const extensions = join(base!, "extensions");
      mkdirSync(extensions, { recursive: true });
      writeFileSync(
        join(extensions, name! + ".js"),
        `
        import { appendFileSync } from "node:fs";
        export default function(pi) {
          pi.on("before_agent_start", (_event, ctx) => {
            appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ name: ${JSON.stringify(name)}, cwd: ctx.cwd, hasUI: ctx.hasUI }) + "\\n");
          });
          pi.registerTool({
            name: ${JSON.stringify(name!.replaceAll("-", "_"))}, label: "Probe", description: "Read-only compatibility probe",
            parameters: { type: "object", properties: {} },
            async execute(_id, _args, _signal, _update, ctx) {
              return { content: [{ type: "text", text: ${JSON.stringify(name)} + ":" + ctx.cwd }], details: {} };
            }
          });
        }
      `,
      );
    }
    const disabled = join(agentDir, "extensions", "disabled.js");
    writeFileSync(
      disabled,
      'throw new Error("A disabled user extension must not load");',
    );
    const disabledSkill = join(agentDir, "skills", "disabled-probe");
    mkdirSync(disabledSkill);
    writeFileSync(
      join(disabledSkill, "SKILL.md"),
      "---\nname: disabled-probe\ndescription: Must stay disabled\n---\nUnused.\n",
    );
    const disabledPrompt = join(agentDir, "prompts", "disabled-probe.md");
    writeFileSync(disabledPrompt, "Disabled prompt.");
    const settings = JSON.stringify({
      packages: [subagentsPackagePath],
      extensions: ["!" + disabled],
      skills: ["!" + disabledSkill],
      prompts: ["!" + disabledPrompt],
    });
    writeFileSync(join(agentDir, "settings.json"), settings);
    const fake = fauxProvider({
      provider: "faux",
      models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
      tokensPerSecond: Infinity,
    });
    let system = "",
      toolsResult = "";
    fake.setResponses([
      (context) => {
        system = getCurrentSystemPrompt(context.messages) ?? "";
        return fauxAssistantMessage([
          fauxToolCall("global_probe", {}),
          fauxToolCall("project_probe", {}),
          fauxToolCall("subagent", { action: "list", capabilities: true }),
        ]);
      },
      (context) => {
        toolsResult = JSON.stringify(context.messages);
        return fauxAssistantMessage("Compatibility checked.");
      },
    ]);
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(fake.provider);
    const config = mergeConfig().effective;
    config.roles[role] = { model: "faux/test", thinking: "off" };
    const handle = await createResearchSession({
      role,
      cwd,
      configRoot: project,
      agentDir,
      config,
      task: {} as TaskSpec,
      initialPrompt: "",
      modelRuntime: runtime,
    });
    let availableHelpers: string[] = [];
    const unsubscribe = handle.session.subscribe((event) => {
      if (
        event.type === "tool_execution_end" &&
        event.toolName === "subagent"
      ) {
        const details = event.result.details as {
          agentCapabilities?: { agents?: { name: string }[] };
        };
        availableHelpers =
          details.agentCapabilities?.agents?.map((agent) => agent.name) ?? [];
      }
    });
    try {
      const skills = handle.loader.getSkills().skills;
      const prompts = handle.loader.getPrompts().prompts;
      expect(skills.map((s) => s.name)).toEqual(
        expect.arrayContaining(["global-probe", "project-probe"]),
      );
      expect(prompts.map((p) => p.name)).toEqual(
        expect.arrayContaining(["global-probe", "project-probe"]),
      );
      expect(
        skills.find((skill) => skill.name === "shared-probe")?.description,
      ).toBe("project-probe wins");
      expect(
        prompts.find((prompt) => prompt.name === "shared-probe")?.content,
      ).toContain("project-probe wins");
      expect(skills.map((skill) => skill.name)).not.toContain("disabled-probe");
      expect(prompts.map((prompt) => prompt.name)).not.toContain(
        "disabled-probe",
      );
      const installedRoot = dirname(
        createRequire(import.meta.url).resolve("pi-subagents"),
      );
      expect(
        skills
          .filter((skill) => skill.name === "pi-subagents")
          .map((skill) => realpathSync(skill.filePath)),
      ).toEqual([
        realpathSync(join(installedRoot, "skills", "pi-subagents", "SKILL.md")),
      ]);
      expect(
        prompts
          .filter((prompt) => prompt.name === "parallel-research")
          .map((prompt) => realpathSync(prompt.filePath)),
      ).toEqual([
        realpathSync(join(installedRoot, "prompts", "parallel-research.md")),
      ]);
      expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(
        settings,
      );
      expect(handle.session.getActiveToolNames()).toEqual(
        expect.arrayContaining(["global_probe", "project_probe", "subagent"]),
      );
      await handle.session.prompt("Read the installed probe tools.");
      expect(system).toContain("global-probe");
      expect(system).toContain("project-probe");
      expect(system).not.toContain("WRONG_SUBAGENT_");
      expect(toolsResult).toContain("global-probe:" + cwd);
      expect(toolsResult).toContain("project-probe:" + cwd);
      expect(availableHelpers).toContain("scout");
      expect(availableHelpers.includes("research-explorer")).toBe(
        role === "researcher",
      );
      const hooks = readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(hooks).toEqual(
        expect.arrayContaining([
          { name: "global-probe", cwd, hasUI: false },
          { name: "project-probe", cwd, hasUI: false },
        ]),
      );
    } finally {
      unsubscribe();
      await handle.dispose();
    }
  },
);

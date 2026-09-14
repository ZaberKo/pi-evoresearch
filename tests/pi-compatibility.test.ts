import { afterEach, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const duplicate = join(root, "older-subagents"),
      duplicateMarker = join(root, "duplicate-loaded");
    mkdirSync(duplicate);
    writeFileSync(
      join(duplicate, "package.json"),
      JSON.stringify({
        name: "@tintinweb/pi-subagents",
        type: "module",
        pi: { extensions: ["./index.js"] },
      }),
    );
    writeFileSync(
      join(duplicate, "index.js"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(duplicateMarker)}, "loaded"); export default function() { throw new Error("The user's other subagents copy must never initialize in this role"); }`,
    );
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
    const settings = JSON.stringify({
      extensions: [duplicate, "!" + disabled],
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
        system = context.systemPrompt ?? "";
        return fauxAssistantMessage([
          fauxToolCall("global_probe", {}),
          fauxToolCall("project_probe", {}),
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
    try {
      expect(handle.loader.getSkills().skills.map((s) => s.name)).toEqual(
        expect.arrayContaining(["global-probe", "project-probe"]),
      );
      expect(existsSync(duplicateMarker)).toBe(false);
      expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(
        settings,
      );
      expect(handle.session.getActiveToolNames()).toEqual(
        expect.arrayContaining(["global_probe", "project_probe", "Agent"]),
      );
      await handle.session.prompt("Read the installed probe tools.");
      expect(system).toContain("global-probe");
      expect(system).toContain("project-probe");
      expect(toolsResult).toContain("global-probe:" + cwd);
      expect(toolsResult).toContain("project-probe:" + cwd);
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
      await handle.dispose();
    }
  },
);

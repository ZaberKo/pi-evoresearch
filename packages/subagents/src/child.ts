import {
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  getAgentDir,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { isAbsolute, join } from "node:path";
import { parseEffort } from "./definitions.js";
import type { ChildInput, Sender, Spawn } from "./runtime-types.js";

function resolveModel(parent: Sender, value: string | undefined) {
  const { model, modelRegistry } = parent.ctx;
  if (!model)
    throw new Error("Choose a parent model before starting a subagent.");
  if (!value || value === "inherit") return model;
  const sep = value.indexOf("/");
  const provider = sep < 0 ? model.provider : value.slice(0, sep);
  const id = sep < 0 ? value : value.slice(sep + 1);
  const found = modelRegistry.find(provider, id);
  if (!found)
    throw new Error(
      `Unknown model: ${provider}/${id}. Specify provider/model, or a model ID from the parent's provider. Without a model, the agent's configured model or the parent's model is used.`,
    );
  return found;
}

export function prepare(
  parent: Sender,
  task: Pick<Spawn, "agent_type" | "model" | "effort">,
): Omit<ChildInput, "creationOrder" | "cwd" | "manager" | "extensionFactory"> {
  const name = task.agent_type ?? "general";
  const fork = name === "fork";
  const agent = fork
    ? undefined
    : parent.definitions.find((def) => def.name === name);
  if (!agent && !fork)
    throw new Error(
      `Unknown subagent type: ${name}. Available types: ${[...parent.definitions.map((def) => def.name), "fork"].join(", ")}.`,
    );
  const model = resolveModel(parent, task.model ?? agent?.model);
  const effort = task.effort ?? agent?.effort;
  const thinkingLevel =
    effort == null ? parent.pi.getThinkingLevel() : parseEffort(effort);
  const inherited = new Set(parent.pi.getActiveTools());
  for (const tool of parent.pi.getAllTools()) {
    if (tool.exposure === "deferred" || tool.exposure === "codemode")
      inherited.add(tool.name);
  }
  const tools = Array.from(inherited).filter(
    (tool) =>
      (!agent?.tools || agent.tools.includes(tool)) &&
      !agent?.disallowedTools?.includes(tool),
  );
  return {
    model,
    thinkingLevel,
    tools,
    systemPrompt: fork ? parent.ctx.getSystemPrompt() : undefined,
    appendSystemPrompt: agent?.systemPrompt,
  };
}

/** Snapshot only public resources of the owning Pi session. */
export async function standaloneSession(
  input: ChildInput,
  parent: Sender,
): Promise<AgentSession> {
  const { ctx, pi, options } = parent;
  const cwd = options.configRoot ?? ctx.cwd;
  const agentDir = options.agentDir ?? getAgentDir();
  const settingsManager = SettingsManager.inMemory(pi.getSettings(), {
    projectTrusted: ctx.isProjectTrusted(),
  });
  const tools = pi.getAllTools();
  const plugin = tools.find((t) => t.name === "subagent_status")?.sourceInfo
    .path;
  const commands = pi.getCommands();
  const sources = [
    ...tools,
    ...commands.filter((cmd) => cmd.source === "extension"),
  ]
    .map((item) => item.sourceInfo.path)
    .filter((path) => path !== plugin && isAbsolute(path));
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    additionalExtensionPaths: [...new Set(sources)],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalSkillPaths: commands
      .filter((cmd) => cmd.source === "skill")
      .map((cmd) => cmd.sourceInfo.path),
    extensionFactories: [
      ...(input.tools.includes("tool_search")
        ? [createToolSearchExtension()]
        : []),
      input.extensionFactory,
    ],
    appendSystemPromptOverride: (parts) =>
      input.appendSystemPrompt ? [...parts, input.appendSystemPrompt] : parts,
  });
  const providers = ctx.modelRegistry.getRegisteredProviderIds().map((id) => ({
    id,
    native: ctx.modelRegistry.getRegisteredNativeProvider(id),
    config: ctx.modelRegistry.getRegisteredProviderConfig(id),
  }));
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  try {
    for (const { id, native, config } of providers) {
      if (native) modelRuntime.registerNativeProvider(native);
      else if (config) modelRuntime.registerProvider(id, config);
    }
    await resourceLoader.reload();
    const errors = resourceLoader.getExtensions().errors;
    if (errors.length)
      throw new Error(
        "Child extension loading failed: " +
          errors.map((e) => e.path + ": " + e.error).join("; "),
      );
    const { session } = await createAgentSession({
      cwd: input.cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      modelRuntime,
      tools: input.tools,
      // Pi otherwise implicitly keeps MCP tools registered for nested execution.
      excludeTools: input.tools.some((n) => n.startsWith("mcp__"))
        ? []
        : ["mcp__*"],
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      sessionManager: input.manager,
    });
    return session;
  } catch (error) {
    await modelRuntime.dispose?.();
    throw error;
  }
}

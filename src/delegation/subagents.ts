import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getHostModules } from "../pi/host-modules.js";
import type { SubagentsInstallation } from "../pi/resources.js";
import { createPackageLoader } from "./package-loader.js";
import {
  getAgentDir,
  parseFrontmatter,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Role } from "../protocol/index.js";
import type { RuntimeAgentRegistration } from "pi-subagents/agents";
import { REVIEWER_HELPER_TOOLS } from "../roles/tools.js";

// Load only upstream PUBLIC exports from the installed package.
type RequiredApi = typeof import("pi-subagents/required-child-extensions");
type CeilingApi = typeof import("pi-subagents/capability-ceiling");
type AgentsApi = typeof import("pi-subagents/agents");

const defaultWaitToolName = "bg_wait";

function configuredWaitToolName(): string {
  // pi-subagents documents this setting and owns validation of the file.
  const path = join(getAgentDir(), "extensions", "subagent", "config.json");
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    const name: unknown = config?.waitTool?.name;
    if (typeof name === "string") return name;
  } catch {
    // The actual registration below also covers upstream's default fallback.
  }
  return defaultWaitToolName;
}

// TODO: Retest explicit mcp:<server> tool selectors after pi-subagents fixes
// https://github.com/nicobailon/pi-subagents/issues/3510. On Pi 1.10.0 the
// plugin can check for tools before the child's MCP server is ready.
export async function subagentsExtension(options: {
  role: Role;
  installation: SubagentsInstallation;
  childExtensionPath?: string;
  wrapPi?: (pi: ExtensionAPI) => ExtensionAPI;
  setWaitToolName: (name: string | null) => void;
}): Promise<ExtensionFactory & { assertReady(): void; dispose(): void }> {
  // Upstream owns a module-local foreground child factory. Each role needs a
  // separate instance, otherwise shutting down one role aborts another's work.
  const host = getHostModules();
  const loader = createPackageLoader(options.installation.root, host.aliases);
  const require = createRequire(
    join(options.installation.root, "package.json"),
  );
  const [upstream, required, ceilings, agents] = await (async () => {
    try {
      const loaded = await Promise.all([
        loader
          .load<{ default: ExtensionFactory }>(options.installation.entry)
          .then((module) => module.default),
        loader.load<RequiredApi>(
          require.resolve("pi-subagents/required-child-extensions"),
        ),
        loader.load<CeilingApi>(
          require.resolve("pi-subagents/capability-ceiling"),
        ),
        loader.load<AgentsApi>(require.resolve("pi-subagents/agents")),
      ]);
      if (
        typeof loaded[0] !== "function" ||
        typeof loaded[1].registerRequiredChildExtensions !== "function" ||
        typeof loaded[2].registerSubagentCapabilityCeiling !== "function" ||
        typeof loaded[3].registerAgentViaEvents !== "function"
      )
        throw new Error(
          "Missing public extension factory, child integration or Agent registration APIs.",
        );
      return loaded;
    } catch (cause) {
      loader.dispose();
      throw new Error(
        "Cannot load installed pi-subagents " +
          options.installation.version +
          " at " +
          options.installation.root +
          ". Research requires the public child-extension, capability and Agent registration APIs.",
        { cause },
      );
    }
  })();
  let ready = false;
  let activationError: unknown;
  const factory: ExtensionFactory = async (pi) => {
    const configuredName = configuredWaitToolName();
    let waitToolName: string | null = null;
    // Resolve ownership before activity.wrapPi restores the session history.
    pi.on("session_start", () => {
      const tools = pi.getAllTools();
      const source = tools.find((tool) => tool.name === "subagent")?.sourceInfo
        .path;
      waitToolName =
        tools.find(
          ({ name, sourceInfo }) =>
            sourceInfo.path === source &&
            (name === configuredName || name === defaultWaitToolName),
        )?.name ?? null;
      options.setWaitToolName(waitToolName);
    });
    await upstream(options.wrapPi?.(pi) ?? pi);
    const registrations: RuntimeAgentRegistration[] = [];
    const cleanup = () => {
      for (const registration of registrations.splice(0).reverse())
        registration.dispose();
    };
    pi.on("session_start", async (_event, ctx) => {
      ready = false;
      activationError = undefined;
      cleanup();
      try {
        if (!pi.getAllTools().some((tool) => tool.name === "subagent"))
          throw new Error("pi-subagents did not register its subagent tool.");
        if (options.childExtensionPath)
          registrations.push(
            required.registerRequiredChildExtensions({
              sessionId: ctx.sessionManager.getSessionId(),
              extensions: [
                { id: "evoresearch-role", path: options.childExtensionPath },
              ],
            }),
          );
        if (options.role === "reviewer")
          registrations.push(
            ceilings.registerSubagentCapabilityCeiling({
              sessionId: ctx.sessionManager.getSessionId(),
              source: "evoresearch-reviewer",
              ceiling: {
                allowedTools: waitToolName
                  ? [...REVIEWER_HELPER_TOOLS, waitToolName]
                  : REVIEWER_HELPER_TOOLS,
              },
            }),
          );
        if (options.role === "researcher") {
          const { frontmatter, body } = parseFrontmatter<
            Record<string, unknown>
          >(
            readFileSync(
              new URL("../roles/agents/research-explorer.md", import.meta.url),
              "utf8",
            ),
          );
          const { name, tools, description, ...definition } = frontmatter;
          if (
            name !== "research-explorer" ||
            typeof tools !== "string" ||
            typeof description !== "string"
          )
            throw new Error("Invalid bundled research-explorer definition.");
          // The upstream factory owns the wrapped Pi API. Let its event
          // listener register against that exact instance, not this API object.
          registrations.push(
            agents.registerAgentViaEvents({
              pi,
              name,
              definition: {
                ...definition,
                description,
                tools: tools.split(",").map((tool) => tool.trim()),
                systemPrompt: body.trim(),
              },
            }),
          );
        }
        ready = true;
      } catch (error) {
        activationError = error;
        cleanup();
        throw error;
      }
    });
    pi.on("session_shutdown", cleanup);
  };
  return Object.assign(factory, {
    dispose: () => loader.dispose(),
    assertReady() {
      if (activationError) throw activationError;
      if (!ready)
        throw new Error(
          "The research Subagent runtime did not finish activation.",
        );
    },
  });
}

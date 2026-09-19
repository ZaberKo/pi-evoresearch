import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getHostModules } from "../pi/host-modules.js";
import type { SubagentsInstallation } from "../pi/resources.js";
import { createJiti } from "jiti";
import {
  parseFrontmatter,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Role } from "../protocol/index.js";

// The upstream package publishes TypeScript. Load its PUBLIC exports through
// the same kind of transpiling loader Pi uses, including in a plain Node build.
interface Registration {
  dispose(): void;
}
interface RequiredApi {
  registerRequiredChildExtensions(input: {
    sessionId: string;
    extensions: { id: string; path: string }[];
  }): Registration;
}
interface CeilingApi {
  registerSubagentCapabilityCeiling(input: {
    sessionId: string;
    source: string;
    ceiling: {
      allowedTools?: string[];
    };
  }): Registration;
}

export const REVIEWER_HELPER_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "list_completed_workers",
  "get_worker",
  "get_result_frontier",
  "subagent",
  "bg_wait",
  "contact_supervisor",
];

export async function subagentsExtension(options: {
  role: Role;
  installation: SubagentsInstallation;
  childExtensionPath?: string;
  wrapPi?: (pi: ExtensionAPI) => ExtensionAPI;
}): Promise<ExtensionFactory & { assertReady(): void }> {
  // Upstream owns a module-local foreground child factory. Each role needs a
  // separate instance, otherwise shutting down one role aborts another's work.
  const host = getHostModules();
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    alias: host.aliases,
    virtualModules: host.modules,
  });
  const require = createRequire(
    join(options.installation.root, "package.json"),
  );
  const [upstream, required, ceilings] = await (async () => {
    try {
      const loaded = await Promise.all([
        jiti.import<ExtensionFactory>(options.installation.entry, {
          default: true,
        }),
        jiti.import<RequiredApi>(
          require.resolve("pi-subagents/required-child-extensions"),
        ),
        jiti.import<CeilingApi>(
          require.resolve("pi-subagents/capability-ceiling"),
        ),
      ]);
      if (
        typeof loaded[0] !== "function" ||
        typeof loaded[1].registerRequiredChildExtensions !== "function" ||
        typeof loaded[2].registerSubagentCapabilityCeiling !== "function"
      )
        throw new Error(
          "Missing public extension factory or child integration APIs.",
        );
      return loaded;
    } catch (cause) {
      throw new Error(
        "Cannot load installed pi-subagents " +
          options.installation.version +
          " at " +
          options.installation.root +
          ". Research requires the public child-extension and capability APIs (tested with 0.69.0).",
        { cause },
      );
    }
  })();
  let ready = false;
  let activationError: unknown;
  const factory: ExtensionFactory = async (pi) => {
    await upstream(options.wrapPi?.(pi) ?? pi);
    const registrations: Registration[] = [];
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
              ceiling: { allowedTools: REVIEWER_HELPER_TOOLS },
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
          const { name, tools, ...definition } = frontmatter;
          if (name !== "research-explorer" || typeof tools !== "string")
            throw new Error("Invalid bundled research-explorer definition.");
          const request: {
            version: 1;
            name: string;
            definition: Record<string, unknown>;
            result?:
              | { ok: true; registration: Registration }
              | { ok: false; error: Error };
          } = {
            version: 1,
            name,
            definition: {
              ...definition,
              tools: tools.split(",").map((tool) => tool.trim()),
              systemPrompt: body.trim(),
            },
          };
          pi.events.emit("pi-subagents:runtime-agent-register:v1", request);
          if (!request.result)
            throw new Error(
              "The installed pi-subagents does not provide runtime Agent registration. Use a release supporting the v1 extension API (tested with 0.69.0).",
            );
          if (!request.result.ok) throw request.result.error;
          registrations.push(request.result.registration);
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
    assertReady() {
      if (activationError) throw activationError;
      if (!ready)
        throw new Error(
          "The research Subagent runtime did not finish activation.",
        );
    },
  });
}

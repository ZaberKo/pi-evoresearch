import type { StreamFn } from "@earendil-works/pi-agent-core";
import { readFileSync, realpathSync } from "node:fs";
import {
  createAgentSessionFromServices,
  type AgentSession,
  type ModelRuntime,
  type SessionManager,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createSubagentExtension,
  parseAgentMarkdown,
} from "@zaberchann/pi-subagents";
import { inside } from "../util.js";
import { CompactionErrors } from "../pi/compaction-errors.js";
import { nativeCompaction } from "../pi/native-compaction.js";
import { researchServices, sessionSettings } from "../pi/resources.js";
import type { ResearchSessionOptions } from "../pi/session.js";
import {
  hasUsageScope,
  helperSessionType,
  usageScopeType,
} from "../pi/usage.js";
import { RESEARCH_MUTATIONS, REVIEWER_HELPER_TOOLS } from "../roles/tools.js";
import type { AssistantActivity } from "./activity.js";
import runtimeBridge, { currentRuntimeBinding } from "./runtime-bridge.js";

type Host = Pick<
  ResearchSessionOptions,
  | "configRoot"
  | "role"
  | "cwd"
  | "wrapModelStream"
  | "signal"
  | "subagentContext"
> & {
  agentDir: string;
  manager: SessionManager;
  activity: AssistantActivity;
  modelRuntime: ModelRuntime;
  persistedSettings: SettingsManager;
  resources: Parameters<typeof researchServices>[0]["resources"];
};

/** The parent owns all descendants, including their usage and request admission.
 * Never forward the parent's mutation tools or formal experiment executor.
 */
export function subagentsExtension(host: Host) {
  const binding = currentRuntimeBinding();
  const paths = new Set<string>();
  const { configRoot, agentDir, role, wrapModelStream, modelRuntime } = host;
  return createSubagentExtension({
    agentDir,
    configRoot,
    taskContext: host.subagentContext,
    definitions:
      role === "researcher"
        ? [
            parseAgentMarkdown(
              readFileSync(
                new URL(
                  "../roles/agents/research-explorer.md",
                  import.meta.url,
                ),
                "utf8",
              ),
            ),
          ]
        : [],
    controller: host.activity.attach,
    onSession(manager) {
      if (!hasUsageScope(manager))
        manager.appendCustomEntry(usageScopeType, {
          session_id: manager.getSessionId(),
        });
      const path = manager.getSessionFile();
      if (path && !paths.has(path)) {
        paths.add(path);
        host.manager.appendCustomEntry(helperSessionType, { file_path: path });
      }
    },
    async createChild(input) {
      const { manager, cwd } = input;
      // Restored sessions can carry a previously recorded working directory.
      if (
        role === "worker" &&
        !inside(realpathSync(host.cwd), realpathSync(cwd))
      )
        throw new Error(
          "Worker subagents must run inside their owning Worker's worktree.",
        );
      const wrapChildStream = wrapModelStream
        ? (request: StreamFn) => wrapModelStream(request, input.creationOrder)
        : undefined;
      const compactionErrors = new CompactionErrors(manager, host.signal);
      let session: AgentSession;
      const background = binding?.background?.();
      const services = await researchServices({
        configRoot,
        agentDir,
        persistedSettings: sessionSettings(host.persistedSettings),
        modelRuntime,
        resources: host.resources,
        inheritProviders: true,
        systemPrompt: input.systemPrompt,
        systemInstructions: input.appendSystemPrompt,
        subagentFactory: input.extensionFactory,
        extensionFactories: [
          ...(background ? [background] : []),
          (pi) => runtimeBridge(pi, binding),
          nativeCompaction({
            manager,
            runtime: modelRuntime,
            session: () => session,
            wrapModelStream: wrapChildStream,
            signal: host.signal,
            onError: compactionErrors.record,
          }),
        ],
      });
      const tools =
        role === "reviewer"
          ? input.tools.filter((name) => REVIEWER_HELPER_TOOLS.includes(name))
          : input.tools;
      ({ session } = await createAgentSessionFromServices({
        services: { ...services, cwd },
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        sessionManager: manager,
        tools,
        excludeTools: [
          ...RESEARCH_MUTATIONS,
          "powershell",
          ...(role === "reviewer" ? ["write", "edit"] : []),
          // Pi keeps MCP tools available to tool_search unless explicitly excluded.
          ...(tools.some((name) => name.startsWith("mcp__")) ? [] : ["mcp__*"]),
        ],
      }));
      if (wrapChildStream)
        session.agent.streamFunction = wrapChildStream(
          session.agent.streamFunction.bind(session.agent),
        );
      return session;
    },
  });
}

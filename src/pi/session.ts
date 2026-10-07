import {
  assertReviewerInputFits,
  summarizeWithinWindow,
  summaryInput,
  textTokens,
} from "./context-budget.js";
import {
  hasUsageScope,
  usageScopeType,
  helperSessionType,
  researchToolUsage,
} from "./usage.js";
import { DEFAULT_CONFIG } from "../config/index.js";
import {
  captureRuntimeScope,
  currentRuntimeBinding,
} from "../delegation/runtime-bridge.js";
import { createChildBridge } from "../delegation/child-bridge.js";
import { subagentsExtension } from "../delegation/subagents.js";
import {
  AssistantActivity,
  activityExtension,
} from "../delegation/activity.js";
import {
  discoverResearchResources,
  researchServices,
  sessionSettings,
} from "./resources.js";
import { researchInputGuard } from "./ui.js";
import { SessionInput } from "./session-input.js";
import { reviewerInitialMessage, xmlText } from "../roles/prompts.js";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { errorMessage } from "../util.js";
import {
  createAgentSessionFromServices,
  type ResourceLoader,
  SettingsManager,
  SessionManager,
  ModelRuntime,
  getAgentDir,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  type ToolDefinition,
  type ExtensionFactory,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { retryAssistantCall, type Provider } from "@earendil-works/pi-ai";
import type {
  FrameworkConfig,
  Role,
  RoleConfig,
  SessionRef,
} from "../protocol/index.js";
import {
  reference,
  openFixedBranch,
  openRecordedSession,
  initializeWorkerContext,
  prepareReviewerBackground,
  initializeRefreshedContext,
  researcherCompaction,
  type ReviewerBackground,
  type FactsSource,
  type Summarize,
} from "./context.js";

export interface ResearchSessionOptions {
  role: Role;
  /** Defaults frozen at Research start, separate from explicit role overrides. */
  modelDefaults?: RoleConfig;
  cwd: string;
  configRoot: string;
  config: FrameworkConfig;
  initialPrompt: string;
  systemInstructions?: string;
  sessionRef?: SessionRef | null;
  parentRef?: SessionRef | null;
  /** Pending summary reset. With sessionRef, append it to the same history. */
  refreshSource?: SessionRef | null;
  allowInterruptedSource?: boolean;
  reloadNotice?: string;
  researcherSessionSnapshot?: SessionRef | null;
  /** Volatile background from the owning Supervisor; never extracted from JSONL. */
  reviewerContext?: ReviewerBackground;
  onReviewerContext?: (context: ReviewerBackground) => void;
  /** Preserve a failed attempt without replacing its last usable context. */
  onInitializationFailure?: (
    manager: SessionManager,
    error: unknown,
  ) => void | Promise<void>;
  customTools?: ToolDefinition[];
  providerGate?: (provider: Provider) => Provider;
  factsPrompt?: FactsSource;
  summarize?: Summarize;
  modelRuntime?: ModelRuntime;
  agentDir?: string;
  /** Additional public extension resources; required subagents and user discovery remain enabled. */
  additionalExtensionPaths?: string[];
  extensionFactories?: ExtensionFactory[];
  activity?: AssistantActivity;
  onActivityChange?: (active: boolean) => void;
  /** Cancels initialization and summary backoff along with the owning role. */
  signal?: AbortSignal;
}
function nativeSessionDir(cwd: string, agentDir: string): string {
  return join(
    agentDir,
    "sessions",
    "--" +
      resolve(cwd)
        .replace(/^[/\\]/, "")
        .replace(/[/\\:]/g, "-") +
      "--",
  );
}
export interface ResearchSession extends CreateAgentSessionResult {
  /** Complete first input; fresh Reviewers include their quoted Researcher background. */
  initialPrompt: string;
  manager: SessionManager;
  runtime: ModelRuntime;
  loader: ResourceLoader;
  sessionRef(): SessionRef;
  sendCustomMessage: AgentSession["sendCustomMessage"];
  compactWhenIdle: AgentSession["compact"];
  promptWhenReady: AgentSession["prompt"];
  abort(): Promise<void>;
  runInScope<T>(callback: () => T): T;
  dispose(): Promise<void>;
}
export async function createResearchSession(
  options: ResearchSessionOptions,
): Promise<ResearchSession> {
  const inScope = captureRuntimeScope();
  const agentDir = options.agentDir ?? getAgentDir();
  const persistedSettings = SettingsManager.create(
    options.configRoot,
    agentDir,
  );
  const runtime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    }));
  const sessionDir = nativeSessionDir(options.cwd, agentDir);
  let manager: SessionManager;
  let inherited = false;
  if (options.sessionRef) {
    manager = openRecordedSession(options.sessionRef, options.cwd, sessionDir);
  } else {
    const source = options.role === "worker" ? options.parentRef : null;
    if (source) {
      manager = openFixedBranch(source, options.cwd, sessionDir);
      inherited = true;
    } else manager = SessionManager.create(options.cwd, sessionDir);
  }
  if (!hasUsageScope(manager))
    manager.appendCustomEntry(usageScopeType, {
      session_id: manager.getSessionId(),
    });
  return inScope(async () => {
    const helperPaths = new Set<string>();
    const binding = currentRuntimeBinding();
    const childBridge = binding
      ? await createChildBridge({
          binding,
          onSession: (path) => {
            if (helperPaths.has(path)) return;
            helperPaths.add(path);
            manager.appendCustomEntry(helperSessionType, { file_path: path });
          },
          modelRuntime: runtime,
          entryPath: manager.getSessionFile()! + ".evoresearch-bridge.mjs",
        })
      : undefined;
    const activity = options.activity ?? new AssistantActivity(() => manager);
    let initialized: CreateAgentSessionResult | undefined;
    let disposeSubagentModules: (() => void) | undefined;
    try {
      const roleConfig = {
        ...options.modelDefaults,
        ...options.config.roles[options.role],
      };
      let summaryThinking = (roleConfig.thinkingLevel ??
        persistedSettings.getDefaultThinkingLevel()) as
        AgentSession["thinkingLevel"] | undefined;
      const modelSpec = roleConfig.model;
      if (modelSpec && !/^[^/]+\/.+$/.test(modelSpec))
        throw new Error(
          "Role model must use provider/model syntax: " + modelSpec,
        );
      let model: ReturnType<ModelRuntime["getModel"]>;
      let summaryTokens = 0;
      let keepRecentTokens = 0;
      let maxContextTokens: number | undefined;
      const summarizeOnce: Summarize =
        options.summarize ??
        (async (request) => {
          updateBudgets();
          const signal =
            request.signal && options.signal
              ? AbortSignal.any([request.signal, options.signal])
              : (request.signal ?? options.signal);
          const result = await retryAssistantCall(
            async () => {
              signal?.throwIfAborted();
              const attempt = await runtime.completeSimple(
                model!,
                {
                  systemPrompt: request.instructions,
                  messages: [
                    {
                      role: "user",
                      content: summaryInput(request),
                      timestamp: Date.now(),
                    },
                  ],
                },
                {
                  maxTokens: Math.min(request.maxTokens, summaryTokens),
                  reasoning:
                    summaryThinking === "off" ? undefined : summaryThinking,
                  signal,
                },
              );
              // Every returned attempt can be billed, including failures. Record
              // it once here; retry cancellation does not add synthetic usage.
              manager.appendUsage(
                "research_summary",
                attempt.provider,
                attempt.model,
                attempt.usage,
              );
              return attempt;
            },
            settings.getRetrySettings(),
            signal,
          );
          if (result.stopReason === "error")
            throw new Error(result.errorMessage ?? "Summary request failed.");
          if (result.stopReason === "aborted" && result.errorMessage)
            throw new Error(result.errorMessage, {
              cause: signal?.aborted ? signal.reason : undefined,
            });
          signal?.throwIfAborted();
          if (result.stopReason === "aborted")
            throw new Error("Summary request cancelled.");
          return result.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("\n");
        });
      const summarize: Summarize = (request) => {
        updateBudgets();
        return summarizeWithinWindow(
          { ...request, maxTokens: Math.min(request.maxTokens, summaryTokens) },
          summarizeOnce,
          model!.contextWindow,
        );
      };
      const factories = [
        researchToolUsage,
        activityExtension(activity),
        ...(options.extensionFactories ?? []),
      ];
      if (options.role === "researcher")
        factories.push(
          researcherCompaction({
            summarize,
            get summaryTokens() {
              updateBudgets();
              return summaryTokens;
            },
            get maxContextTokens() {
              return maxContextTokens;
            },
            facts: options.factsPrompt,
          }),
        );
      const resources = await discoverResearchResources({
        configRoot: options.configRoot,
        agentDir,
        persistedSettings,
        additionalExtensionPaths: options.additionalExtensionPaths,
      });
      const subagentFactory = await subagentsExtension({
        installation: resources.subagents,
        role: options.role,
        childExtensionPath: childBridge?.entryPath,
        wrapPi: (pi) => activity.wrapPi(pi),
      });
      disposeSubagentModules = () => subagentFactory.dispose();
      const services = await researchServices({
        configRoot: options.configRoot,
        agentDir,
        persistedSettings,
        modelRuntime: runtime,
        subagentFactory,
        resources,
        extensionFactories: [...factories, researchInputGuard],
        systemInstructions: options.systemInstructions,
      });
      const loader = services.resourceLoader;
      const gate = () => {
        if (options.providerGate)
          for (const provider of runtime.getProviders())
            runtime.registerNativeProvider(options.providerGate(provider));
      };
      gate();
      // Only role/host choices are explicit. Pi resolves saved/default/provider model
      // selection and clamps thinking itself when no choice has been made.
      const explicitModel = modelSpec
        ? runtime.getModel(
            modelSpec.slice(0, modelSpec.indexOf("/")),
            modelSpec.slice(modelSpec.indexOf("/") + 1),
          )
        : undefined;
      if (modelSpec && !explicitModel)
        throw new Error(
          "Configured model is not in the Pi model catalog: " + modelSpec,
        );
      const memorySettings = sessionSettings(persistedSettings);
      const settings = memorySettings.manager;
      if (roleConfig.compaction !== undefined)
        await memorySettings.setCompaction(roleConfig.compaction);
      // Native extensions may select a model within this session. Summary requests
      // use that live selection, without re-reading the host or frozen role config.
      const updateBudgets = () => {
        if (initialized?.session.model) {
          model = initialized.session.model;
          summaryThinking = initialized.session.thinkingLevel;
        }
        const compaction = settings.getCompactionSettings(model!);
        // Match Pi's ordinary history-summary output budget. Worker inheritance
        // is the one independent budget; subsequent Worker compact is native Pi.
        const requested =
          options.role === "worker"
            ? (options.config.roles.worker.inheritance_summary_tokens ??
              DEFAULT_CONFIG.roles.worker.inheritance_summary_tokens!)
            : Math.floor(compaction.reserveTokens * 0.8);
        summaryTokens = Math.min(
          requested,
          model!.maxTokens > 0 ? model!.maxTokens : Infinity,
        );
        keepRecentTokens = compaction.keepRecentTokens;
        maxContextTokens = model!.contextWindow - compaction.reserveTokens;
      };
      const thinkingLevel = roleConfig.thinkingLevel;
      if (
        thinkingLevel &&
        !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
          thinkingLevel,
        )
      )
        throw new Error("Unsupported thinking level: " + thinkingLevel);
      // Construct without starting extensions or an LLM turn. This lets native Pi
      // select the actual model before inherited context is compacted for its window.
      const result = await createAgentSessionFromServices({
        services: { ...services, cwd: options.cwd, settingsManager: settings },
        model: explicitModel,
        thinkingLevel:
          thinkingLevel as CreateAgentSessionOptions["thinkingLevel"],
        sessionManager: manager,
        customTools: options.customTools,
      });
      initialized = result;
      model = result.session.model;
      if (!model) {
        throw new Error(
          result.modelFallbackMessage ??
            "No available Pi model. Configure Pi credentials and select a Pi model.",
        );
      }
      summaryThinking = result.session.thinkingLevel;
      updateBudgets();
      let initialPrompt = options.initialPrompt;
      if (inherited)
        await initializeWorkerContext({
          manager,
          summarize,
          summaryTokens,
          facts: options.factsPrompt,
        });
      else if (options.role === "researcher" && options.refreshSource)
        await initializeRefreshedContext({
          manager,
          source: options.refreshSource,
          cwd: options.cwd,
          summarize,
          summaryTokens,
          facts: options.factsPrompt,
          allowInterruptedSource: options.allowInterruptedSource,
          notice: options.reloadNotice,
        });
      if (!options.sessionRef && !options.refreshSource && options.reloadNotice)
        initialPrompt += `\n\n<reload_notice>\n${xmlText(options.reloadNotice)}\n</reload_notice>`;
      // Let native Pi handle context pressure when the session starts a turn.
      result.session.refreshContext();
      await result.session.bindExtensions({});
      subagentFactory.assertReady();
      gate();
      if (
        options.role === "reviewer" &&
        !options.sessionRef &&
        options.researcherSessionSnapshot
      ) {
        updateBudgets();
        const inputTokens =
          maxContextTokens! -
          textTokens(result.session.systemPrompt) -
          textTokens(
            JSON.stringify(
              result.session.agent.state.tools.map(
                ({ name, description, parameters }) => ({
                  name,
                  description,
                  parameters,
                }),
              ),
            ),
          );
        // Check the intact task before spending tokens preparing any background.
        assertReviewerInputFits({
          background: { summary: "", recentConversation: "" },
          task: initialPrompt,
          inputTokens,
        });
        const background =
          options.reviewerContext ??
          (await prepareReviewerBackground({
            source: options.researcherSessionSnapshot,
            cwd: options.cwd,
            summarize,
            summaryTokens,
            keepRecentTokens,
          }));
        assertReviewerInputFits({
          background,
          task: initialPrompt,
          inputTokens,
        });
        initialPrompt = reviewerInitialMessage(background, initialPrompt);
        if (!options.reviewerContext) options.onReviewerContext?.(background);
      }

      // Keep the base system prompt in the native session, without a parallel log.
      // Per-request extension transformations are not a saved request transcript.
      const recordedPrompt = manager
        .getBranch()
        .findLast(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "evoresearch.system_prompt",
        );
      if (
        recordedPrompt?.type !== "custom" ||
        recordedPrompt.data !== result.session.systemPrompt
      )
        manager.appendCustomEntry(
          "evoresearch.system_prompt",
          result.session.systemPrompt,
        );

      const input = new SessionInput(
        result.session,
        activity,
        inScope,
        options.onActivityChange,
      );
      let disposeWork: Promise<void> | undefined;
      return {
        ...result,
        initialPrompt,
        manager,
        runtime,
        loader,
        sessionRef: () => reference(manager),
        sendCustomMessage: input.sendCustomMessage,
        promptWhenReady: input.promptWhenReady,
        abort: () => input.abort(),
        runInScope: inScope,
        compactWhenIdle: input.compactWhenIdle,
        dispose() {
          return inScope(() => {
            if (disposeWork) return disposeWork;
            const closingInput = input.close();
            // Headless Pi's agent_end may wait for background children. Stop those
            // concurrently, before awaiting the parent's drain.
            disposeWork = (async () => {
              try {
                // A helper shutdown failure must not abandon the native abort or a
                // still-cancelling summary while its providers/store are released.
                const outcomes = await Promise.allSettled([
                  activity.shutdown(),
                  closingInput,
                ]);
                const failed = outcomes.find(
                  (outcome) => outcome.status === "rejected",
                );
                if (failed?.status === "rejected") throw failed.reason;
              } finally {
                try {
                  await inScope(() =>
                    result.session.extensionRunner?.emit({
                      type: "session_shutdown",
                      reason: "quit",
                    }),
                  );
                } finally {
                  try {
                    result.session.dispose();
                  } finally {
                    disposeSubagentModules?.();
                    await childBridge?.dispose();
                  }
                }
              }
            })();
            return disposeWork;
          });
        },
      };
    } catch (error) {
      const diagnostics: string[] = [];
      try {
        if (initialized) {
          try {
            await inScope(() =>
              initialized!.session.extensionRunner?.emit({
                type: "session_shutdown",
                reason: "quit",
              }),
            );
          } finally {
            initialized.session.dispose();
          }
        }
      } catch (cleanupError) {
        diagnostics.push("Session cleanup: " + errorMessage(cleanupError));
      } finally {
        try {
          disposeSubagentModules?.();
        } catch (cleanupError) {
          diagnostics.push("Subagent cleanup: " + errorMessage(cleanupError));
        }
        try {
          await childBridge?.dispose();
        } catch (cleanupError) {
          diagnostics.push(
            "Helper bridge cleanup: " + errorMessage(cleanupError),
          );
        }
      }
      if (options.onInitializationFailure) {
        try {
          // Pi keeps setup-only entries in memory. The accepted task input
          // creates its native file and flushes any already billed summary usage.
          // An inherited/resumed file already has a conversation; do not repeat it.
          const file = manager.getSessionFile();
          if (!file || !existsSync(file))
            manager.appendMessage({
              role: "user",
              content: options.initialPrompt,
              timestamp: Date.now(),
            });
          manager.appendCustomEntry("evoresearch.initialization_error", {
            message: errorMessage(error),
            timestamp: Date.now(),
          });
          await options.onInitializationFailure(manager, error);
        } catch (recordingError) {
          diagnostics.push(
            "Failed to preserve the initialization attempt: " +
              errorMessage(recordingError),
          );
        }
      }
      if (diagnostics.length)
        throw new Error(errorMessage(error) + "\n\n" + diagnostics.join("\n"), {
          cause: error,
        });
      throw error;
    }
  });
}

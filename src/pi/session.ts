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
import { join, resolve } from "node:path";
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
import type { Provider } from "@earendil-works/pi-ai";
import type {
  FrameworkConfig,
  Role,
  RoleConfig,
  SessionRef,
  TaskSpec,
} from "../protocol/index.js";
import {
  reference,
  openFixedBranch,
  openRecordedSession,
  initializeInheritedContext,
  initializeRefreshedContext,
  researcherCompaction,
  type FactsSource,
  type Summarize,
} from "./context.js";

export interface ResearchSessionOptions {
  role: Role;
  /** Defaults frozen at Research start, separate from explicit role overrides. */
  modelDefaults?: () => RoleConfig | undefined;
  onModelChange?: (model: string, thinking: string) => Promise<void>;
  cwd: string;
  configRoot: string;
  config: FrameworkConfig;
  task: TaskSpec;
  initialPrompt: string;
  systemInstructions?: string;
  sessionRef?: SessionRef | null;
  parentRef?: SessionRef | null;
  refreshSource?: SessionRef | null;
  allowInterruptedSource?: boolean;
  reloadNotice?: string;
  researcherSessionSnapshot?: SessionRef | null;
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
  manager: SessionManager;
  runtime: ModelRuntime;
  loader: ResourceLoader;
  sessionRef(): SessionRef;
  actualModel(): string | null;
  actualThinking(): AgentSession["thinkingLevel"];
  sendCustomMessage: AgentSession["sendCustomMessage"];
  compactWhenIdle: AgentSession["compact"];
  promptWhenReady: AgentSession["prompt"];
  syncModel(): Promise<void>;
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
    const source =
      options.role === "worker"
        ? options.parentRef
        : options.role === "reviewer"
          ? options.researcherSessionSnapshot
          : null;
    if (source) {
      manager = openFixedBranch(source, options.cwd, sessionDir);
      inherited = true;
    } else manager = SessionManager.create(options.cwd, sessionDir);
  }
  const binding = currentRuntimeBinding();
  const childBridge = binding
    ? await createChildBridge({
        binding,
        modelRuntime: runtime,
        entryPath: manager.getSessionFile()! + ".evoresearch-bridge.mjs",
      })
    : undefined;
  const activity = options.activity ?? new AssistantActivity(() => manager);
  let initialized: CreateAgentSessionResult | undefined;
  let disposeSubagentModules: (() => void) | undefined;
  try {
    const desiredRole = () => ({
      ...options.modelDefaults?.(),
      ...options.config.roles[options.role],
    });
    const roleConfig = desiredRole();
    let summaryThinking = (roleConfig.thinking ??
      persistedSettings.getDefaultThinkingLevel()) as
      | AgentSession["thinkingLevel"]
      | undefined;
    const modelSpec = roleConfig.model;
    if (modelSpec && !/^[^/]+\/.+$/.test(modelSpec))
      throw new Error(
        "Role model must use provider/model syntax: " + modelSpec,
      );
    let model: ReturnType<ModelRuntime["getModel"]>;
    let summaryTokens =
      options.role === "worker"
        ? options.config.context.worker_inheritance.summary_tokens
        : options.config.context.researcher.summary_tokens;
    let keepRecentTokens = options.config.context.researcher.keep_recent_tokens;
    let maxContextTokens: number | undefined;
    const summarize: Summarize =
      options.summarize ??
      (async (request) => {
        const result = await runtime.completeSimple(
          model!,
          {
            systemPrompt: request.instructions,
            messages: [
              {
                role: "user",
                content:
                  (request.previousSummary
                    ? `Previous summary:\n${request.previousSummary}\n\n`
                    : "") + request.conversation,
                timestamp: Date.now(),
              },
            ],
          },
          {
            maxTokens: Math.min(request.maxTokens, summaryTokens),
            reasoning: summaryThinking === "off" ? undefined : summaryThinking,
            signal: request.signal,
          },
        );
        if (result.stopReason === "error" || result.stopReason === "aborted")
          throw new Error(result.errorMessage ?? "Summary request failed.");
        return result.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n");
      });
    const factories = [
      activityExtension(activity),
      ...(options.extensionFactories ?? []),
    ];
    if (options.role === "researcher")
      factories.push(
        researcherCompaction({
          summarize,
          get summaryTokens() {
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
    // Recalculate from configured budgets after every model switch.
    const updateBudgets = () => {
      const usableContext = Math.max(
        1,
        model!.contextWindow -
          Math.min(model!.maxTokens, Math.floor(model!.contextWindow / 4)),
      );
      summaryTokens = Math.max(
        1,
        Math.min(
          options.role === "worker"
            ? options.config.context.worker_inheritance.summary_tokens
            : options.config.context.researcher.summary_tokens,
          model!.maxTokens,
          Math.floor(usableContext / 4),
        ),
      );
      keepRecentTokens = Math.max(
        1,
        Math.min(
          options.config.context.researcher.keep_recent_tokens,
          Math.floor(usableContext / 2),
        ),
      );
      maxContextTokens = Math.max(
        1,
        usableContext - Math.min(2048, Math.floor(usableContext / 4)),
      );
    };
    const thinking = roleConfig.thinking;
    if (
      thinking &&
      !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
        thinking,
      )
    )
      throw new Error("Unsupported thinking level: " + thinking);
    // Construct without starting extensions or an LLM turn. This lets native Pi
    // select the actual model before inherited context is compacted for its window.
    const result = await createAgentSessionFromServices({
      services: { ...services, cwd: options.cwd, settingsManager: settings },
      model: explicitModel,
      thinkingLevel: thinking as CreateAgentSessionOptions["thinkingLevel"],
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
    const updateCompaction = async () => {
      if (options.role === "researcher") {
        const budget = {
          reserveTokens: Math.ceil(
            model!.contextWindow *
              (1 - options.config.context.researcher.compact_at),
          ),
          keepRecentTokens,
        };
        await memorySettings.setCompaction({
          enabled: true,
          ...budget,
          // Pi's per-model settings take precedence over ordinary budgets.
          // Researcher memory is governed by the research configuration.
          modelOverrides: { [`${model!.provider}/${model!.id}`]: budget },
        });
      }
    };
    try {
      await updateCompaction();
      if (inherited)
        await initializeInheritedContext({
          manager,
          role: options.role as "worker" | "reviewer",
          initialPrompt: options.initialPrompt,
          summarize,
          summaryTokens,
          keepRecentTokens,
          facts: options.factsPrompt,
        });
      else if (
        !options.sessionRef &&
        options.role === "researcher" &&
        options.refreshSource
      )
        await initializeRefreshedContext({
          manager,
          source: options.refreshSource,
          cwd: options.cwd,
          sessionDir,
          summarize,
          summaryTokens,
          facts: options.factsPrompt,
          allowInterruptedSource: options.allowInterruptedSource,
          notice: options.reloadNotice,
        });
      else if (!options.sessionRef)
        manager.appendCustomMessageEntry(
          "evoresearch-task",
          options.initialPrompt,
          true,
        );
      if (!options.sessionRef && !options.refreshSource && options.reloadNotice)
        manager.appendCustomMessageEntry(
          "evoresearch-reload",
          options.reloadNotice,
          true,
        );
      // Let native Pi handle context pressure when the session starts a turn.
      result.session.refreshContext();
    } catch (error) {
      result.session.dispose();
      throw error;
    }
    // Native continuations and calls from the host UI must retain this role's
    // helper-discovery scope without changing globals for other sessions.
    for (const method of [
      "prompt",
      "sendCustomMessage",
      "compact",
      "executeBash",
    ] as const) {
      const original = result.session[method].bind(result.session) as (
        ...args: any[]
      ) => any;
      (result.session as any)[method] = (...args: any[]) =>
        inScope(() => original(...args));
    }
    await result.session.bindExtensions({});
    subagentFactory.assertReady();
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

    gate();
    let compactQueue: Promise<unknown> = Promise.resolve();
    let disposed = false;
    let disposeWork: Promise<void> | undefined;
    let lastChoice = JSON.stringify(roleConfig);
    let modelQueue: Promise<void> = Promise.resolve();
    const initialModel = model.provider + "/" + model.id;
    const syncModel = (): Promise<void> => {
      const pending = modelQueue.then(() =>
        inScope(async () => {
          if (disposed || result.session.isCompacting) return;
          const choice = desiredRole(),
            fingerprint = JSON.stringify(choice);
          if (fingerprint === lastChoice) return;
          const spec = choice.model ?? initialModel;
          const slash = spec.indexOf("/");
          if (slash < 1)
            throw new Error(
              "Role model must use provider/model syntax: " + spec,
            );
          let next = runtime.getModel(
            spec.slice(0, slash),
            spec.slice(slash + 1),
          );
          if (!next) {
            await runtime.refresh({ allowNetwork: false });
            gate();
            next = runtime.getModel(
              spec.slice(0, slash),
              spec.slice(slash + 1),
            );
          }
          if (!next)
            throw new Error(
              "Selected Pi model is unavailable to this research role: " + spec,
            );
          if (
            result.session.model?.provider !== next.provider ||
            result.session.model.id !== next.id
          )
            await result.session.setModel(next);
          if (choice.thinking !== undefined)
            result.session.setThinkingLevel(
              choice.thinking as AgentSession["thinkingLevel"],
            );
          model = next;
          summaryThinking = result.session.thinkingLevel;
          updateBudgets();
          await updateCompaction();
          await options.onModelChange?.(spec, result.session.thinkingLevel);
          lastChoice = fingerprint;
        }),
      );
      modelQueue = pending.catch(() => undefined);
      return pending;
    };
    // Public Agent listeners are awaited. Apply after tools, before Pi captures
    // the model/thinking snapshot for the next LLM turn. Never interrupt a stream.
    const unsubscribeModel = result.session.agent.subscribe(async (event) => {
      if (event.type === "turn_end") await syncModel();
    });
    const readyForInput = async () => {
      // Pi sendCustomMessage(triggerTurn) bypasses prompt()'s manual-compaction
      // guard. Serialize delivery before native queue/steer handling.
      await compactQueue;
      // Pre-prompt auto compaction starts before Pi marks the agent streaming.
      while (result.session.isCompacting && !disposed)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (disposed) throw new Error("Research session is disposed.");
      await syncModel();
    };
    const sendCustomMessage: AgentSession["sendCustomMessage"] = async (
      ...args
    ) => {
      await readyForInput();
      return result.session.sendCustomMessage(...args);
    };
    return {
      ...result,
      manager,
      runtime,
      loader,
      sessionRef: () => reference(manager),
      actualModel: () =>
        result.session.model
          ? result.session.model.provider + "/" + result.session.model.id
          : null,
      actualThinking: () => result.session.thinkingLevel,
      sendCustomMessage,
      async promptWhenReady(...args) {
        await readyForInput();
        return result.session.prompt(...args);
      },
      syncModel,
      runInScope: inScope,
      compactWhenIdle(instructions?: string) {
        const compact = compactQueue.then(async () => {
          await result.session.waitForIdle();
          // A native role can be idle while background assistants still owe it
          // results. Every manual entry point waits for their delivery too.
          while (
            !disposed &&
            (result.session.isCompacting ||
              !activity.ready(result.session.isIdle))
          )
            await new Promise((resolve) => setTimeout(resolve, 20));
          if (disposed) throw new Error("Research session is disposed.");
          await syncModel();
          return result.session.compact(instructions);
        });
        compactQueue = compact.catch(() => undefined);
        return compact;
      },
      dispose() {
        if (disposeWork) return disposeWork;
        disposed = true;
        unsubscribeModel();
        // AgentSession.abort() does not cancel manual compaction. Wait for its
        // cancellation before releasing the store/provider/extension resources.
        result.session.abortCompaction();
        result.session.abortBranchSummary();
        result.session.abortBash();
        const aborting = result.session.abort();
        // Headless Pi's agent_end may wait for background children. Stop those
        // concurrently, before awaiting the parent's drain.
        disposeWork = (async () => {
          try {
            // A helper shutdown failure must not abandon the native abort or a
            // still-cancelling summary while its providers/store are released.
            const outcomes = await Promise.allSettled([
              activity.shutdown(),
              aborting,
              modelQueue,
              compactQueue,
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
      },
    };
  } catch (error) {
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
    } catch {
      // Keep the initialization failure as the actionable error.
    } finally {
      disposeSubagentModules?.();
      await childBridge?.dispose();
    }
    throw error;
  }
}

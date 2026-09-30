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
import { reviewerInitialMessage } from "../roles/prompts.js";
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
  refreshSource?: SessionRef | null;
  allowInterruptedSource?: boolean;
  reloadNotice?: string;
  researcherSessionSnapshot?: SessionRef | null;
  /** Volatile background from the owning Supervisor; never extracted from JSONL. */
  reviewerContext?: ReviewerBackground;
  onReviewerContext?: (context: ReviewerBackground) => void;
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
        | AgentSession["thinkingLevel"]
        | undefined;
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
          const result = await runtime.completeSimple(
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
              signal: request.signal,
            },
          );
          // Usage is metadata, not a conversation message. Record it even when
          // the provider reports a billed failure; do not duplicate it on compaction.
          manager.appendUsage(
            "research_summary",
            result.provider,
            result.model,
            result.usage,
          );
          if (result.stopReason === "error" || result.stopReason === "aborted")
            throw new Error(result.errorMessage ?? "Summary request failed.");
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
          initialPrompt: options.initialPrompt,
          summarize,
          summaryTokens,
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
      else if (!options.sessionRef && options.role !== "reviewer")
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
            sessionDir,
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

      const compactWork = new Set<Promise<unknown>>();
      let inputAdmission: Promise<void> = Promise.resolve();
      let inputCancellation = new AbortController();
      let disposed = false;
      let disposeWork: Promise<void> | undefined;
      const readyForInput = async () => {
        // Pre-prompt auto compaction starts before Pi marks the agent streaming.
        while (result.session.isCompacting && !disposed)
          await new Promise((resolve) => setTimeout(resolve, 20));
        if (disposed) throw new Error("Research session is disposed.");
      };
      // Pi is not streaming while prompt() prepares input, compaction and plugin
      // hooks. Serialize admission until Pi starts or queues the request, not
      // until its model response ends, so steering remains available mid-run.
      const admitInput = <T>(
        start: (admitted: () => void, check: () => void) => Promise<T>,
      ) => {
        const signal = inputCancellation.signal;
        const check = () => {
          if (disposed) throw new Error("Research session is disposed.");
          signal.throwIfAborted();
        };
        const previous = inputAdmission;
        let admitted!: () => void;
        inputAdmission = new Promise<void>((resolve) => {
          admitted = resolve;
        });
        return inScope(async () => {
          try {
            check();
            // A plugin's input hook may still be pending when the session is
            // cancelled. Release queued work without waiting on that hook.
            let cancelled!: () => void;
            try {
              await new Promise<void>((resolve, reject) => {
                cancelled = () => reject(signal.reason);
                signal.addEventListener("abort", cancelled, { once: true });
                void previous.then(resolve);
              });
            } finally {
              signal.removeEventListener("abort", cancelled);
            }
            await readyForInput();
            check();
            return await start(admitted, check);
          } finally {
            admitted();
          }
        });
      };
      const sendCustomMessage: AgentSession["sendCustomMessage"] = (...args) =>
        admitInput((admitted) => {
          const sending = result.session.sendCustomMessage(...args);
          // sendCustomMessage synchronously starts or queues its input.
          admitted();
          return sending;
        });
      return {
        ...result,
        initialPrompt,
        manager,
        runtime,
        loader,
        sessionRef: () => reference(manager),
        sendCustomMessage,
        promptWhenReady: (text, options) =>
          admitInput((admitted, check) =>
            result.session.prompt(text, {
              ...options,
              preflightResult(disposition) {
                // An asynchronous input hook can finish after abort/disposal. Pi has
                // not started its model turn yet, so reject at this public boundary.
                check();
                options?.preflightResult?.(disposition);
                admitted();
              },
            }),
          ),
        abort: () =>
          inScope(async () => {
            inputCancellation.abort(new Error("Research input was aborted."));
            inputCancellation = new AbortController();
            result.session.abortCompaction();
            result.session.abortBranchSummary();
            result.session.abortBash();
            await result.session.abort();
          }),
        runInScope: inScope,
        compactWhenIdle(instructions?: string) {
          // Reserve the same admission queue as input. Pi reports idle during
          // prompt preparation, so waitForIdle alone can race its async hooks.
          // Hold admission through compact; later input must use the new context.
          const compact = admitInput(async (_admitted, check) => {
            await result.session.waitForIdle();
            // A native role can be idle while background assistants still owe it
            // results. Every manual entry point waits for their delivery too.
            while (
              !disposed &&
              (result.session.isCompacting ||
                !activity.ready(result.session.isIdle))
            ) {
              check();
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            check();
            return result.session.compact(instructions);
          });
          const tracked = compact
            .catch(() => undefined)
            .finally(() => {
              compactWork.delete(tracked);
            });
          compactWork.add(tracked);
          return compact;
        },
        dispose() {
          return inScope(() => {
            if (disposeWork) return disposeWork;
            disposed = true;
            inputCancellation.abort(new Error("Research session is disposed."));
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
                  ...compactWork,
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
  });
}

import type { ModelControl } from "./model-control.js";
import { prepareSessionSummary } from "./summary.js";
import { nativeCompaction } from "./native-compaction.js";
import { CompactionErrors } from "./compaction-errors.js";
import {
  hasUsageScope,
  usageScopeType,
  helperSessionType,
  researchToolUsage,
} from "./usage.js";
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
import { cancelledInputGuard } from "./input-cancellation.js";
import { reviewerInitialMessage } from "../roles/prompts.js";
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
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type {
  FrameworkConfig,
  Role,
  RoleConfig,
  SessionRef,
} from "../protocol/index.js";
import { forkRecordedSession } from "./session-records.js";
import {
  reference,
  openRecordedSession,
  initializeWorkerContext,
  prepareReviewerBackground,
  initializeRefreshedContext,
  researcherCompaction,
  type ReviewerBackground,
  type Summarize,
} from "./context.js";

export interface ResearchSessionOptions {
  role: Role;
  modelControl?: ModelControl;
  /** Defaults frozen at Research start, separate from explicit role overrides. */
  modelDefaults?: RoleConfig;
  cwd: string;
  configRoot: string;
  projectTrusted?: boolean;
  config: FrameworkConfig;
  initialPrompt: string;
  systemInstructions?: string;
  sessionRef?: SessionRef | null;
  /** Fixed source for a new Worker's summary, never copied into its history. */
  parentRef?: SessionRef | null;
  /** Pending summary reset. With sessionRef, append it to the same history. */
  refreshSource?: SessionRef | null;
  /** Verified history to copy for a Researcher fork or Reviewer recovery. */
  forkSource?: SessionRef | null;
  allowInterruptedSource?: boolean;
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
  /** Wrap the conversation and summary requests explicitly owned by this role. */
  wrapModelStream?: (request: StreamFn) => StreamFn;
  /** Framework context for the next input after refresh or ordinary compact. */
  continuationPrompt?: () => string | Promise<string>;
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
  /** Framework events preserve detailed hook failures without changing Pi's native stream. */
  subscribe: AgentSession["subscribe"];
  /** Reset history context and return the next input for the runner to submit. */
  refreshWhenIdle(): Promise<string>;
  sendNotificationBatch(
    messages: Parameters<AgentSession["sendCustomMessage"]>[0][],
  ): Promise<void>;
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
    { projectTrusted: options.projectTrusted },
  );
  const runtime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    }));
  const sessionDir = nativeSessionDir(options.cwd, agentDir);
  const forkSource = options.sessionRef ? null : options.forkSource;
  const manager = options.sessionRef
    ? openRecordedSession(options.sessionRef, options.cwd, sessionDir)
    : forkSource
      ? await forkRecordedSession(forkSource, options.cwd, sessionDir)
      : SessionManager.create(options.cwd, sessionDir);
  const inheritanceSource =
    !options.sessionRef && options.role === "worker"
      ? options.parentRef
      : undefined;
  if (!hasUsageScope(manager))
    manager.appendCustomEntry(usageScopeType, {
      session_id: manager.getSessionId(),
    });
  return inScope(async () => {
    const compactionErrors = new CompactionErrors(manager, options.signal);
    let unsubscribeCompaction: () => void = () => {};
    const helperPaths = new Set<string>();
    const activity = options.activity ?? new AssistantActivity(() => manager);
    const binding = currentRuntimeBinding();
    const childBridge = binding
      ? await createChildBridge({
          binding,
          waitToolName: () => activity.waitToolName,
          onSession: (path) => {
            if (helperPaths.has(path)) return;
            helperPaths.add(path);
            manager.appendCustomEntry(helperSessionType, { file_path: path });
          },
          entryPath: manager.getSessionFile()! + ".evoresearch-bridge.mjs",
        })
      : undefined;
    let initialized: CreateAgentSessionResult | undefined;
    let disposeSubagentModules: (() => void) | undefined;
    try {
      const roleConfig = {
        ...options.modelDefaults,
        ...options.config.roles[options.role],
      };
      const modelSpec = roleConfig.model;
      if (modelSpec && !/^[^/]+\/.+$/.test(modelSpec))
        throw new Error(
          "Role model must use provider/model syntax: " + modelSpec,
        );
      const prepareSummary = (
        signal?: AbortSignal,
        messages?: AgentMessage[],
      ) =>
        prepareSessionSummary({
          session: initialized!.session,
          runtime,
          manager,
          summarize: options.summarize,
          messages,
          modelControl: options.modelControl,
          wrapModelStream: options.wrapModelStream,
          signal:
            signal && options.signal
              ? AbortSignal.any([signal, options.signal])
              : (signal ?? options.signal),
        });
      const factories: ExtensionFactory[] = [
        (pi) => researchToolUsage(pi, () => activity.waitToolName),
        activityExtension(activity),
        ...(options.modelControl ? [options.modelControl.extension] : []),
        ...(options.extensionFactories ?? []),
      ];
      if (options.role === "researcher")
        factories.push(
          researcherCompaction({
            prepareSummary,
            prepareContinuation: options.continuationPrompt,
            appendContext: (content) => {
              manager.appendMessage({
                role: "user",
                content,
                timestamp: Date.now(),
              });
              initialized!.session.refreshContext();
            },
            onError: compactionErrors.record,
          }),
        );
      else
        factories.push(
          nativeCompaction({
            session: () => initialized!.session,
            runtime,
            manager,
            modelControl: options.modelControl,
            wrapModelStream: options.wrapModelStream,
            signal: options.signal,
            onError: compactionErrors.record,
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
        setWaitToolName: (name) => {
          activity.waitToolName = name;
        },
      });
      disposeSubagentModules = () => subagentFactory.dispose();
      const services = await researchServices({
        configRoot: options.configRoot,
        agentDir,
        persistedSettings,
        modelRuntime: runtime,
        subagentFactory,
        resources,
        extensionFactories: [
          ...factories,
          researchInputGuard,
          cancelledInputGuard,
        ],
        systemInstructions: options.systemInstructions,
      });
      const loader = services.resourceLoader;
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
      const settings = sessionSettings(
        persistedSettings,
        roleConfig.compaction,
      );
      const thinkingLevel = roleConfig.thinkingLevel;
      if (
        thinkingLevel &&
        !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
          thinkingLevel,
        )
      )
        throw new Error("Unsupported thinking level: " + thinkingLevel);
      // Construct without starting extensions or an LLM turn. This lets native Pi
      // select the role model before generating any inherited background.
      const result = await createAgentSessionFromServices({
        services: { ...services, cwd: options.cwd, settingsManager: settings },
        model: explicitModel,
        thinkingLevel:
          thinkingLevel as CreateAgentSessionOptions["thinkingLevel"],
        sessionManager: manager,
        customTools: options.customTools,
        // Only Bash runs through the process guard. Reviewers never edit files.
        excludeTools:
          options.role === "reviewer"
            ? ["powershell", "write", "edit"]
            : ["powershell"],
      });
      initialized = result;
      if (options.wrapModelStream) {
        // Configure this Agent's StreamFn. The runtime and its model registry
        // remain shared with extensions exactly as Pi constructed them.
        const agent = result.session.agent;
        agent.streamFunction = options.wrapModelStream(
          agent.streamFunction.bind(agent),
        );
      }
      unsubscribeCompaction = result.session.subscribe(
        compactionErrors.observe,
      );
      options.modelControl?.attach(result.session, manager);
      if (!result.session.model) {
        throw new Error(
          result.modelFallbackMessage ??
            "No available Pi model. Configure Pi credentials and select a Pi model.",
        );
      }
      if (forkSource) {
        const { model, thinkingLevel } = result.session;
        manager.appendModelChange(model.provider, model.id);
        manager.appendThinkingLevelChange(thinkingLevel);
      }
      let initialPrompt = options.initialPrompt;
      if (inheritanceSource) {
        await initializeWorkerContext({
          manager,
          source: inheritanceSource,
          cwd: options.cwd,
          // Route the summary using the parent material, without installing
          // that material in the child's session or model context.
          summarize: async (request) =>
            (await prepareSummary(request.signal, request.messages)).summarize(
              request,
            ),
        });
      } else if (options.role === "researcher" && options.refreshSource) {
        const summary = await prepareSummary();
        await initializeRefreshedContext({
          manager,
          source: options.refreshSource!,
          cwd: options.cwd,
          summarize: summary.summarize,
          allowInterruptedSource: options.allowInterruptedSource,
        });
      }
      // Let native Pi handle context pressure when the session starts a turn.
      result.session.refreshContext();
      await result.session.bindExtensions({});
      subagentFactory.assertReady();
      if (
        options.role === "reviewer" &&
        !options.sessionRef &&
        !forkSource &&
        options.researcherSessionSnapshot
      ) {
        let background = options.reviewerContext;
        if (!background) {
          const summary = await prepareSummary();
          background = await prepareReviewerBackground({
            source: options.researcherSessionSnapshot,
            cwd: options.cwd,
            summarize: summary.summarize,
            keepRecentTokens: summary.keepRecentTokens,
          });
        }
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
        compactWhenIdle: (instructions) =>
          input.changeContextWhenIdle(() =>
            compactionErrors.run(() => result.session.compact(instructions)),
          ),
        subscribe: (listener) =>
          compactionErrors.subscribe(result.session, listener),
        sendNotificationBatch: input.sendNotificationBatch,
        refreshWhenIdle: () =>
          input.changeContextWhenIdle(async (signal) => {
            if (options.role !== "researcher")
              throw new Error(
                "Only the Researcher can refresh its research context.",
              );
            const source = reference(manager);
            const summary = await prepareSummary(signal);
            const continuation = await initializeRefreshedContext({
              manager,
              source,
              cwd: options.cwd,
              summarize: summary.summarize,
              prepareContinuation: options.continuationPrompt,
              signal,
            });
            result.session.refreshContext();
            return (
              continuation ||
              "Continue the research from the summary and current records."
            );
          }),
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
                    options.modelControl?.dispose();
                    unsubscribeCompaction();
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
      unsubscribeCompaction();
      options.modelControl?.dispose();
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
          // A history fork already has a file, but still has a new task input.
          const file = manager.getSessionFile();
          if (forkSource || !file || !existsSync(file))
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

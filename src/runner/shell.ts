import type { ProcessGuard } from "../resources/process-guard.js";
import { Type } from "typebox";
import { mkdir, open, stat } from "node:fs/promises";
import {
  createBashToolDefinition,
  type BashOperations,
  type BashToolDetails,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Evaluation, Worker } from "../protocol/index.js";
import type { Actor } from "../supervisor/service.js";
import { Store } from "../store/index.js";
import { request } from "./rpc.js";
import { safePath } from "../git.js";
import { executeShell, validateShellOptions } from "./shell-process.js";
import { processIdentity, errorMessage, id } from "../util.js";

export interface ShellControlOptions {
  /** This execution was explicitly declared as a formal evaluation by its tool call. */
  evaluation?: boolean;
  controlTimeoutMs?: number;
  killGraceMs?: number;
  guard?: ProcessGuard;
  shellPath?: string;
}
/** Standard bash execution; full experiments additionally register durable process evidence. */
export function researchBashOperations(
  store: Store,
  researchId: string,
  worker: Worker,
  actor: Actor,
  control: ShellControlOptions = {},
): BashOperations {
  const timeoutMs = control.controlTimeoutMs ?? 30000;
  const controlSignal = (signal?: AbortSignal) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  return {
    async exec(command, cwd, options) {
      validateShellOptions(options.signal, options.timeout);
      const full = control.evaluation === true;
      let executionCwd = cwd;
      let evaluation: Evaluation | undefined,
        startReleased = false,
        finishRecorded = false;
      if (full) {
        try {
          executionCwd = await safePath(worker.worktree, cwd);
          if (!(await stat(executionCwd)).isDirectory())
            throw new Error("The path is not a directory");
        } catch (error) {
          throw new Error(
            "Formal experiments run from an existing directory inside this Worker's worktree; the current directory " +
              cwd +
              " is not. Details: " +
              errorMessage(error),
          );
        }
        const beginId = id();
        try {
          // One durable request stays in the Supervisor's FIFO until admitted.
          // Queue waiting has no execution/control timeout; session cancellation
          // still aborts it, including when the owning Supervisor shuts down.
          const response = await request<{ result: Evaluation }>(
            store,
            researchId,
            "supervisor",
            "begin_evaluation",
            { actor, worker_id: worker.worker_id, command },
            beginId,
            options.signal,
          );
          evaluation = response.result;
        } catch (error) {
          // Admission may race cancellation. The Supervisor reconciles an
          // accepted-but-never-started execution using this same request ID.
          store.enqueue(
            researchId,
            "supervisor",
            "cancel_evaluation_request",
            { actor, worker_id: worker.worker_id, begin_request_id: beginId },
            id(),
          );
          if (options.signal?.aborted) throw new Error("aborted");
          throw error;
        }
      }
      let output: Awaited<ReturnType<typeof open>> | undefined;
      try {
        if (options.signal?.aborted) throw new Error("aborted");
        if (evaluation) {
          await mkdir(evaluation.output_directory, { recursive: false });
          output = await open(evaluation.log_path, "wx", 0o600);
        }
        const env = { ...process.env, ...options.env };
        delete env.EVORESEARCH_RUNNER_TOKEN;
        let timedOut = false,
          appliedTimeout = options.timeout;
        // Experimental code is released only after durable process registration.
        const execution = await executeShell({
          shellPath: control.shellPath,
          args: full
            ? [
                "--noprofile",
                "--norc",
                "-c",
                'IFS= read -r evoresearch_start && test "$evoresearch_start" = go && eval "$1"',
                "evoresearch",
                command,
              ]
            : ["--noprofile", "--norc", "-c", command],
          cwd: executionCwd,
          env,
          guard: control.guard,
          signal: options.signal,
          killGraceMs: control.killGraceMs,
          onData: options.onData,
          writeOutput: output
            ? async (chunk) => {
                await output!.writeFile(chunk);
              }
            : undefined,
          waitForGroup: full,
          releaseInput: full ? "go\n" : undefined,
          onReleased: () => {
            startReleased = true;
          },
          timeout: () => {
            const limit = full
              ? store.getResearch(researchId).limits.evaluation_timeout_seconds
              : null;
            return limit === null
              ? options.timeout
              : Math.min(limit, options.timeout ?? limit);
          },
          beforeStart: evaluation
            ? async (pid) => {
                const identity = await processIdentity(pid);
                if (!identity)
                  throw new Error(
                    "Execution exited before process registration",
                  );
                await request(
                  store,
                  researchId,
                  "supervisor",
                  "evaluation_process",
                  {
                    actor,
                    evaluation_id: evaluation!.evaluation_id,
                    pid,
                    process_start: identity,
                  },
                  id(),
                  controlSignal(options.signal),
                );
              }
            : undefined,
        });
        timedOut = execution.timedOut;
        appliedTimeout = execution.timeout;
        const result = { exitCode: execution.exitCode };
        if (output) {
          await output.sync();
          await output.close();
          output = undefined;
        }
        if (options.signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error("timeout:" + appliedTimeout);
        if (evaluation) {
          const completed = await request<{ result: Evaluation }>(
            store,
            researchId,
            "supervisor",
            "finish_evaluation",
            {
              actor,
              evaluation_id: evaluation.evaluation_id,
              exit_code: result.exitCode,
              error:
                result.exitCode === 0 ? null : "Shell exited unsuccessfully",
            },
            id(),
            controlSignal(),
          );
          finishRecorded = true;
          if (
            result.exitCode === 0 &&
            completed.result.status !== "succeeded"
          ) {
            const message =
              "Shell exited with code 0, but the framework rejected the experiment: " +
              (completed.result.error ?? completed.result.status);
            options.onData(Buffer.from("\n" + message + "\n"));
            throw new Error(message);
          }
        }
        return result;
      } catch (error) {
        if (output) {
          try {
            await output.sync();
          } catch {}
          try {
            await output.close();
          } catch {}
        }
        if (evaluation && !finishRecorded) {
          // Never wait for an offline Supervisor in the failure path; the mailbox is durable.
          store.enqueue(
            researchId,
            "supervisor",
            "finish_evaluation",
            {
              actor,
              evaluation_id: evaluation.evaluation_id,
              exit_code: null,
              error: errorMessage(error),
              proof: startReleased ? undefined : { never_started: true },
            },
            id(),
          );
        }
        if (options.signal?.aborted) throw new Error("aborted");
        throw error;
      }
    },
  };
}
type ResearchBashParameters = Type.TObject<
  ReturnType<typeof createBashToolDefinition>["parameters"]["properties"] & {
    evaluation: Type.TOptional<Type.TBoolean>;
  }
>;

export function researchBash(
  store: Store,
  researchId: string,
  worker: Worker,
  actor: Actor,
  control: Omit<ShellControlOptions, "evaluation"> = {},
): ToolDefinition<ResearchBashParameters, BashToolDetails | undefined> {
  const native = createBashToolDefinition(worker.worktree);
  type NativeCall = Parameters<typeof native.execute>;
  return {
    ...native,
    description:
      native.description +
      " Set evaluation:true only for a formal experiment. This records its reviewed code, isolated output directory and outcome; ordinary setup/debug commands omit it.",
    parameters: Type.Object({
      ...native.parameters.properties,
      evaluation: Type.Optional(
        Type.Boolean({
          description:
            "Declare this command as a formal experiment; defaults to false.",
        }),
      ),
    }),
    async execute(
      callId: NativeCall[0],
      input: NativeCall[1] & { evaluation?: boolean },
      signal: NativeCall[2],
      onUpdate: NativeCall[3],
      ctx: NativeCall[4],
    ) {
      // Bind the declaration to this invocation. No shared flag can leak between
      // overlapping tools or between a formal run and an ordinary shell command.
      const tool = createBashToolDefinition(worker.worktree, {
        operations: researchBashOperations(store, researchId, worker, actor, {
          ...control,
          evaluation: input.evaluation === true,
        }),
      });
      return tool.execute(callId, input, signal, onUpdate, ctx);
    },
  };
}

/** Ordinary Pi bash tools keep their native rendering and result handling; only process ownership changes. */
export function guardedBashOperations(
  guard: ProcessGuard,
  shellPath?: string | (() => string | undefined),
): BashOperations {
  return {
    async exec(command, cwd, options) {
      validateShellOptions(options.signal, options.timeout);
      const result = await executeShell({
        shellPath: typeof shellPath === "function" ? shellPath() : shellPath,
        args: ["-c", command],
        cwd,
        env: options.env ?? process.env,
        guard,
        signal: options.signal,
        timeout: () => options.timeout,
        onData: options.onData,
        killGraceMs: 0,
      });
      // These two strings are Pi's native BashOperations error protocol, used
      // by createBashToolDefinition to format cancellation and timeout output.
      if (options.signal?.aborted) throw new Error("aborted");
      if (result.timedOut) throw new Error("timeout:" + result.timeout);
      return { exitCode: result.exitCode };
    },
  };
}

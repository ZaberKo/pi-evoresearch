import type { ProcessGuard } from "../resources/process-guard.js";
import { mkdir, open, stat } from "node:fs/promises";
import {
  createBashToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ShellSettings } from "../pi/shell.js";
import type { Evaluation, Worker } from "../protocol/index.js";
import type { Actor } from "../supervisor/service.js";
import { Store } from "../store/index.js";
import { CONTROL_REQUEST_TIMEOUT_MS, request, requestControl } from "./rpc.js";
import { safePath } from "../git.js";
import { executeShell, validateShellOptions } from "./shell-process.js";
import { errorCode, errorMessage, id } from "../util.js";
import { processIdentity } from "../process/identity.js";

export interface EvaluationControlOptions {
  controlTimeoutMs?: number;
  ownerSignal?: AbortSignal;
  killGraceMs?: number;
  guard?: ProcessGuard;
  shellPath?: string;
  onEvaluation?: (evaluation: Evaluation) => void | Promise<void>;
  onPhase?: (phase: "queued" | "running" | "finishing") => void | Promise<void>;
  onExit?: (exitCode: number | null) => void;
  onTerminationError?: (error: Error) => void;
  onStorageError?: (error: unknown) => void;
}
/** Internal formal-experiment executor used by background_bash. */
export function createEvaluationOperations(
  store: Store,
  researchId: string,
  worker: Worker,
  actor: Actor,
  control: EvaluationControlOptions = {},
): BashOperations {
  const timeoutMs = control.controlTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS;
  const storage = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      control.onStorageError?.(error);
      throw error;
    }
  };
  const executionError = (error: unknown, signal?: AbortSignal) =>
    signal?.aborted && errorCode(error) === "request_cancelled"
      ? Object.assign(new Error("aborted", { cause: error }), {
          code: "SHELL_CANCELLED",
        })
      : error;
  // Saving outputs can take longer than a control acknowledgement (e.g. LFS).
  // Enqueue first so shutdown cancels only our wait, not the durable outcome.
  const finishRequest = (args: Record<string, unknown>) => {
    const requestId = id();
    store.enqueue(
      researchId,
      "supervisor",
      "finish_evaluation",
      args,
      requestId,
    );
    return control.controlTimeoutMs !== undefined
      ? requestControl<{ result: Evaluation }>(
          store,
          researchId,
          "supervisor",
          "finish_evaluation",
          args,
          requestId,
          control.ownerSignal,
          timeoutMs,
        )
      : request<{ result: Evaluation }>(
          store,
          researchId,
          "supervisor",
          "finish_evaluation",
          args,
          requestId,
          control.ownerSignal,
        );
  };
  const reportFailure = async (
    original: unknown,
    method: string,
    args: Record<string, unknown>,
  ): Promise<never> => {
    // request enqueues durably before waiting; a timeout leaves reconciliation
    // work in the mailbox. Reporting trouble must not replace the actual failure.
    try {
      if (method === "finish_evaluation") {
        const completed = await finishRequest(args);
        await control.onEvaluation?.(completed.result);
        if (completed.result.archive_error)
          throw new Error(
            "Run outputs could not be saved: " + completed.result.archive_error,
          );
        if (
          completed.result.error &&
          completed.result.error !== errorMessage(original)
        )
          original = Object.assign(
            new Error(completed.result.error, { cause: original }),
            {
              code: errorCode(original),
            },
          );
      } else {
        await requestControl(
          store,
          researchId,
          "supervisor",
          method,
          args,
          id(),
          undefined,
          timeoutMs,
        );
      }
    } catch (cleanup) {
      throw Object.assign(
        new Error(
          errorMessage(original) +
            "\nCould not confirm experiment cleanup: " +
            errorMessage(cleanup),
          { cause: original },
        ),
        { code: errorCode(original), cleanup_error: cleanup },
      );
    }
    throw original;
  };
  return {
    async exec(command, cwd, options) {
      validateShellOptions(options.signal, options.timeout);
      let executionCwd = cwd;
      let evaluation: Evaluation,
        startReleased = false;
      await control.onPhase?.("queued");
      try {
        executionCwd = await safePath(worker.worktree_path, cwd);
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
        await control.onEvaluation?.(evaluation);
      } catch (error) {
        // Admission may race cancellation. The Supervisor reconciles an
        // accepted-but-never-started execution using this same request ID.
        return reportFailure(
          executionError(error, options.signal),
          "cancel_evaluation_request",
          {
            actor,
            worker_id: worker.worker_id,
            begin_request_id: beginId,
          },
        );
      }
      let output: Awaited<ReturnType<typeof open>> | undefined;
      let result: { exitCode: number | null };
      try {
        if (options.signal?.aborted)
          throw Object.assign(new Error("aborted"), {
            code: "SHELL_CANCELLED",
          });
        try {
          await mkdir(evaluation.output_directory, { recursive: false });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new Error(
              "Allocated run directory already exists: " +
                evaluation.output_directory +
                ". The command was not started and existing run files were not overwritten. " +
                "Inspect the directory and this tool result before retrying; " +
                "This run number remains used; the next formal call allocates a new one.",
              { cause: error },
            );
          control.onStorageError?.(error);
          throw error;
        }
        output = await storage(() => open(evaluation.log_path, "wx", 0o600));
        const env = { ...(options.env ?? process.env) };
        delete env.EVORESEARCH_RUNNER_TOKEN;
        let timedOut = false,
          appliedTimeout = options.timeout;
        // Experimental code is released only after durable process registration.
        const execution = await executeShell({
          shellPath: control.shellPath,
          args: [
            "--noprofile",
            "--norc",
            "-c",
            'IFS= read -r evoresearch_start && test "$evoresearch_start" = go && eval "$1"',
            "evoresearch",
            command,
          ],
          cwd: executionCwd,
          env,
          guard: control.guard,
          signal: options.signal,
          killGraceMs: control.killGraceMs,
          onData: options.onData,
          onTerminationError: control.onTerminationError,
          writeOutput: async (chunk) => {
            await storage(() => output!.writeFile(chunk));
          },
          waitForGroup: true,
          releaseInput: "go\n",
          onReleased: () => {
            startReleased = true;
          },
          timeout: () => {
            const limit =
              store.getResearch(researchId).limits.evaluation_timeout_seconds;
            return limit === null
              ? options.timeout
              : Math.min(limit, options.timeout ?? limit);
          },
          beforeStart: async (pid) => {
            const identity = await processIdentity(pid);
            if (!identity)
              throw new Error("Execution exited before process registration");
            await requestControl(
              store,
              researchId,
              "supervisor",
              "evaluation_process",
              {
                actor,
                evaluation_id: evaluation.evaluation_id,
                pid,
                process_start_identity: identity,
              },
              id(),
              options.signal,
              timeoutMs,
            );
            await control.onPhase?.("running");
          },
        });
        timedOut = execution.timedOut;
        appliedTimeout = execution.timeout;
        control.onExit?.(execution.exitCode);
        await control.onPhase?.("finishing");
        result = { exitCode: execution.exitCode };
        if (output) {
          await storage(() => output!.sync());
          await storage(() => output!.close());
          output = undefined;
        }
        if (options.signal?.aborted)
          throw Object.assign(new Error("aborted"), {
            code: "SHELL_CANCELLED",
          });
        if (timedOut)
          throw Object.assign(new Error("timeout:" + appliedTimeout), {
            code: "SHELL_TIMEOUT",
          });
      } catch (error) {
        if (output) {
          try {
            await storage(() => output!.sync());
          } catch {}
          try {
            await storage(() => output!.close());
          } catch {}
        }
        const original = executionError(error, options.signal);
        return reportFailure(original, "finish_evaluation", {
          actor,
          evaluation_id: evaluation.evaluation_id,
          exit_code: null,
          error: errorMessage(original),
          proof: startReleased ? undefined : { never_started: true },
        });
      }

      // Execution produced its one final outcome. A confirmation/validation
      // failure cannot replace this durable intent with a conflicting report.
      const completed = await finishRequest({
        actor,
        evaluation_id: evaluation.evaluation_id,
        exit_code: result.exitCode,
        error: result.exitCode === 0 ? null : "Shell exited unsuccessfully",
      });
      await control.onEvaluation?.(completed.result);
      if (completed.result.archive_error)
        throw new Error(
          "Experiment ended, but its output files could not be saved: " +
            completed.result.archive_error +
            ". Inspect the files and resolve the Git or filesystem problem before starting a new run.",
        );
      if (result.exitCode === 0 && completed.result.status !== "succeeded") {
        const message =
          "Shell exited with code 0, but the framework rejected the experiment: " +
          (completed.result.error ?? completed.result.status);
        options.onData(Buffer.from("\n" + message + "\n"));
        throw new Error(message);
      }
      if (
        result.exitCode !== 0 &&
        completed.result.error &&
        completed.result.error !== "Shell exited unsuccessfully"
      )
        throw new Error(completed.result.error);
      return result;
    },
  };
}
/** Ordinary Pi bash tools keep their native rendering and result handling; only process ownership changes. */
export function managedBashTool(
  cwd: string,
  guard: ProcessGuard,
  settings: () => ShellSettings,
): ToolDefinition {
  const tool = createBashToolDefinition(cwd) as unknown as ToolDefinition;
  tool.execute = (id, input, signal, onUpdate, ctx) => {
    const current = settings();
    const scoped = createBashToolDefinition(ctx.cwd, {
      commandPrefix: current.getShellCommandPrefix(),
      operations: guardedBashOperations(guard, current.getShellPath()),
    }) as unknown as ToolDefinition;
    return scoped.execute(id, input, signal, onUpdate, ctx);
  };
  return tool;
}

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

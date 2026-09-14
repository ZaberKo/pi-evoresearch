import type { ProcessGuard } from "../resources/process-guard.js";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import {
  createBashToolDefinition,
  type BashOperations,
} from "@earendil-works/pi-coding-agent";
import type { Evaluation, Worker } from "../protocol/index.js";
import type { Actor } from "../supervisor/service.js";
import { Store } from "../store/index.js";
import { request } from "./rpc.js";
import { verifyInputs } from "../evaluation/inputs.js";
import { executeShell, validateShellOptions } from "./shell-process.js";
import { processIdentity, sleep, errorMessage, id, hash } from "../util.js";

export interface ShellControlOptions {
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
  const task = store.getResearch(researchId).task;
  const timeoutMs = control.controlTimeoutMs ?? 30000;
  const controlSignal = (signal?: AbortSignal) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  return {
    async exec(input, cwd, options) {
      validateShellOptions(options.signal, options.timeout);
      const marked = input.trimStart().startsWith("# evoresearch: full\n");
      const command = marked
        ? input.trimStart().slice("# evoresearch: full\n".length)
        : input;
      const full = marked || command.trim() === task.evaluation.command.trim();
      let evaluation: Evaluation | undefined,
        startReleased = false,
        finishRecorded = false;
      if (full) {
        for (const setup of task.evaluation.setup_commands ?? [])
          if (
            !store.setting(
              "setup:" +
                researchId +
                ":" +
                worker.worker_id +
                ":" +
                hash(setup),
            )
          )
            throw new Error(
              "Run the declared setup command successfully before the full experiment: " +
                setup,
            );
        for (const variable of task.evaluation.pass_environment ?? [])
          if ((options.env?.[variable] ?? process.env[variable]) === undefined)
            throw new Error(
              "Required experiment environment variable is missing: " +
                variable,
            );
        if (task.evaluation.inputs?.length) {
          const baseline = store.setting<Record<string, string>>(
            "inputs:" + researchId,
          );
          if (!baseline)
            throw new Error(
              "The research has no captured input fingerprints; re-check the research before running experiments.",
            );
          await verifyInputs(task, worker.worktree, baseline);
        }
        let beginId = id();
        while (true) {
          try {
            const response = await request<{ result: Evaluation }>(
              store,
              researchId,
              "supervisor",
              "begin_evaluation",
              { actor, worker_id: worker.worker_id, command },
              beginId,
              controlSignal(options.signal),
            );
            evaluation = response.result;
            break;
          } catch (error) {
            if (
              errorMessage(error).toLowerCase().includes("capacity") &&
              !options.signal?.aborted
            ) {
              await sleep(200);
              beginId = id();
              continue;
            }
            // The original request may still be accepted after this caller stops waiting.
            // Its cancellation is itself durable and reconciled by the Supervisor.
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
        if (evaluation) {
          env.EVORESEARCH_OUTPUT_DIR =
            process.platform === "win32"
              ? evaluation.output_directory.replaceAll("\\", "/")
              : evaluation.output_directory;
        } else delete env.EVORESEARCH_OUTPUT_DIR;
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
          cwd: full
            ? join(worker.worktree, task.evaluation.working_directory)
            : cwd,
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
          timeout: () =>
            full
              ? (store.getResearch(researchId).limits
                  .evaluation_timeout_seconds ?? options.timeout)
              : options.timeout,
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
        const setup = (task.evaluation.setup_commands ?? []).find(
          (value) => value.trim() === command.trim(),
        );
        if (!full && result.exitCode === 0 && setup)
          store.setSetting(
            "setup:" + researchId + ":" + worker.worker_id + ":" + hash(setup),
            { command: setup, completed_at: Date.now() },
          );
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
export function researchBash(
  store: Store,
  researchId: string,
  worker: Worker,
  actor: Actor,
  control: ShellControlOptions = {},
): ReturnType<typeof createBashToolDefinition> {
  return createBashToolDefinition(worker.worktree, {
    operations: researchBashOperations(
      store,
      researchId,
      worker,
      actor,
      control,
    ),
  });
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
      if (options.signal?.aborted) throw new Error("aborted");
      if (result.timedOut) throw new Error("timeout:" + result.timeout);
      return { exitCode: result.exitCode };
    },
  };
}

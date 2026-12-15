import { spawn } from "node:child_process";
import { rawError } from "../error-text.js";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type {
  CommandProcess,
  ProcessGuard,
} from "../resources/process-guard.js";
import * as pi from "@earendil-works/pi-coding-agent";
import {
  inspectProcessGroup,
  terminateProcessTree,
} from "../resources/process-group.js";
import { scheduleTimeout, sleep } from "../util.js";

export function validateShellOptions(
  signal?: AbortSignal,
  timeout?: number,
): void {
  if (signal?.aborted)
    throw Object.assign(new Error("aborted"), { code: "SHELL_CANCELLED" });
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0))
    throw new Error("Shell timeout must be a positive finite number.");
}

interface ShellExecution {
  args: string[];
  shellPath?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  guard?: ProcessGuard;
  signal?: AbortSignal;
  timeout?: () => number | undefined;
  killGraceMs?: number;
  onData: (chunk: Buffer) => void;
  onTerminationError?: (error: Error) => void;
  writeOutput?: (chunk: Buffer) => Promise<void>;
  beforeStart?: (pid: number) => Promise<void>;
  releaseInput?: string;
  onReleased?: () => void;
  waitForGroup?: boolean;
}

/** Shared output, cancellation and whole-process-group lifecycle for native bash tools.
 * A full experiment can hold stdin until its process identity is durably registered.
 */
export async function executeShell(execution: ShellExecution) {
  validateShellOptions(execution.signal, execution.timeout?.());
  let shell: ReturnType<typeof pi.getShellConfig>;
  try {
    shell = pi.getShellConfig(execution.shellPath);
  } catch (error) {
    if (!execution.writeOutput) throw error;
    throw new Error(rawError(error), { cause: error });
  }
  let args = execution.args;
  let env = execution.env;
  let input = execution.releaseInput;
  if (shell.commandTransport === "stdin" || shell.commandTransport === "env") {
    const commandIndex = args.indexOf("-c");
    const command = args[commandIndex + 1];
    if (commandIndex < 0 || command === undefined)
      throw new Error("Shell command is missing -c");
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const positional = args.slice(commandIndex + 3);
    const script =
      (positional.length
        ? "set -- " + positional.map(quote).join(" ") + "\n"
        : "") + command;
    if (shell.commandTransport === "stdin") {
      input = script + "\n" + (input ?? "");
      args = shell.args;
    } else {
      // Formal experiments pass their script as $1 to the start gate.
      env = { ...env, [pi.SHELL_COMMAND_ENV_VAR]: script };
      args = [
        ...args.slice(0, commandIndex),
        ...shell.args,
        ...args.slice(commandIndex + 2, commandIndex + 3),
      ];
    }
  }
  let timedOut = false,
    appliedTimeout: number | undefined;
  return new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    cancelled: boolean;
    timeout?: number;
  }>((resolve, reject) => {
    const child: CommandProcess = (
      execution.guard ? execution.guard.spawn.bind(execution.guard) : spawn
    )(shell.shell, args, {
      cwd: execution.cwd,
      env,
      ...(execution.guard
        ? {}
        : { detached: process.platform !== "win32", windowsHide: true }),
      stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] as [
        "pipe" | "ignore",
        "pipe",
        "pipe",
      ],
    });
    let cancelTimeout: (() => void) | undefined,
      killTimer: ReturnType<typeof setTimeout> | undefined;
    let writeChain = Promise.resolve(),
      registration = Promise.resolve();
    let failure: Error | undefined;
    let killSentAt: number | undefined;
    const terminationFailed = (error: Error) => {
      failure = error;
      execution.onTerminationError?.(error);
    };
    const abort = () => {
      if (!child.pid) return;
      try {
        if (execution.guard) child.kill("SIGTERM");
        else
          void terminateProcessTree(child.pid, "SIGTERM").catch(
            terminationFailed,
          );
      } catch {}
      if (!killTimer)
        killTimer = setTimeout(() => {
          killSentAt = performance.now();
          try {
            if (execution.guard) child.kill("SIGKILL");
            else
              void terminateProcessTree(child.pid!, "SIGKILL").catch(
                terminationFailed,
              );
          } catch {}
        }, execution.killGraceMs ?? 2000);
    };
    // A stop request can arrive while the already finished command's log is
    // draining. Only record cancellation while the execution is still live.
    let cancelled = false;
    const cancel = () => {
      if (timedOut || cancelled) return;
      cancelled = true;
      cancelTimeout?.();
      abort();
    };
    const data = (chunk: Buffer, stream: Readable) => {
      try {
        execution.onData(chunk);
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        abort();
      }
      if (execution.writeOutput) {
        // Slow disks must backpressure the pipes, not accumulate an unbounded
        // chain of captured output buffers during long background commands.
        stream.pause();
        writeChain = writeChain
          .then(async () => {
            await execution.writeOutput!(chunk);
          })
          .catch((error) => {
            failure = error instanceof Error ? error : new Error(String(error));
            abort();
          })
          .finally(() => stream.resume());
      }
    };
    child.stdout!.on("data", (chunk: Buffer) => data(chunk, child.stdout!));
    child.stderr!.on("data", (chunk: Buffer) => data(chunk, child.stderr!));
    const outputDrained = Promise.all(
      [child.stdout!, child.stderr!].map((stream) =>
        finished(stream, {
          readable: true,
          writable: false,
          cleanup: true,
        }).catch((error) => {
          failure ??= error instanceof Error ? error : new Error(String(error));
          abort();
        }),
      ),
    );
    child.stdin?.on("error", () => {});
    execution.signal?.addEventListener("abort", cancel, { once: true });
    child.once("spawn", () => {
      registration = (async () => {
        if (execution.signal?.aborted) {
          abort();
          return;
        }
        await execution.beforeStart?.(child.pid!);
        if (execution.signal?.aborted) {
          abort();
          return;
        }
        const timeout = execution.timeout?.();
        appliedTimeout = timeout;
        if (timeout)
          cancelTimeout = scheduleTimeout(timeout * 1000, () => {
            timedOut = true;
            abort();
          });
        if (input) {
          execution.onReleased?.();
          child.stdin!.end(input);
        }
      })().catch((error) => {
        failure = error instanceof Error ? error : new Error(String(error));
        abort();
      });
    });
    child.on("error", (error) => {
      failure = error;
      if (
        (error as NodeJS.ErrnoException).code === "PROCESS_TERMINATION_FAILED"
      )
        execution.onTerminationError?.(error);
    });
    child.once("close", (code) => {
      void (async () => {
        await registration;
        try {
          try {
            // A redirected background child need not keep stdio open. Keep the
            // timeout and escalation armed until the whole execution is gone.
            if (
              child.pid &&
              process.platform !== "win32" &&
              (execution.waitForGroup || killTimer)
            ) {
              while (true) {
                const state = await inspectProcessGroup(child.pid);
                if (state === "exited") break;
                if (
                  state === "unknown" ||
                  (killSentAt !== undefined &&
                    performance.now() - killSentAt > 2000)
                )
                  throw Object.assign(
                    new Error(
                      "Cannot confirm that the command process group has exited",
                    ),
                    { code: "PROCESS_EXIT_UNCONFIRMED" },
                  );
                await sleep(25);
              }
            }
          } catch (error) {
            failure ??=
              error instanceof Error ? error : new Error(String(error));
            abort();
          }
          execution.signal?.removeEventListener("abort", cancel);
          cancelTimeout?.();
          // GuardedChild.close confirms process exit, but its readable pipes
          // can still contain data paused behind a slow log write. Drain them
          // before observing the final write chain and letting the caller close
          // the log, on both success and failure.
          await outputDrained;
          await writeChain;
        } finally {
          if (killTimer && child.pid) {
            try {
              if (
                process.platform === "win32" ||
                (await inspectProcessGroup(child.pid)) === "exited"
              )
                clearTimeout(killTimer);
            } catch (error) {
              failure ??=
                error instanceof Error ? error : new Error(String(error));
            }
          }
        }
        if (failure) throw failure;
        resolve({
          exitCode: code,
          timedOut,
          cancelled,
          timeout: appliedTimeout,
        });
      })().catch(reject);
    });
  });
}

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { CommandProcess, ProcessGuard } from "./process-guard.js";

const owner = new AsyncLocalStorage<ProcessGuard | undefined>();
const nativeExec = promisify(execFile);

/** Runtime commands share their owner's existing guard; frontend checks do not. */
export function withCommandGuard<T>(
  guard: ProcessGuard | undefined,
  work: () => T,
): T {
  return owner.run(guard, work);
}

/** Streaming commands use the same owner as buffered commands. */
export function spawnCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): CommandProcess {
  const guard = owner.getStore();
  const settings = {
    ...options,
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  };
  return guard
    ? guard.spawn(command, args, settings)
    : spawn(command, args, settings);
}

/** execFile's text result/error contract, with guarded runtime ownership. */
export function executeCommand(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const guard = owner.getStore();
  if (!guard)
    return nativeExec(command, args, { ...options, encoding: "utf8" });
  return new Promise((resolve, reject) => {
    const child = guard.spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const buffers: Record<"stdout" | "stderr", Buffer[]> = {
      stdout: [],
      stderr: [],
    };
    const lengths = { stdout: 0, stderr: 0 };
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    let failure: Error | undefined;
    for (const stream of ["stdout", "stderr"] as const)
      child[stream].on("data", (chunk: Buffer) => {
        if (failure) return;
        const remaining = Math.max(0, maxBuffer - lengths[stream]);
        buffers[stream].push(chunk.subarray(0, remaining));
        lengths[stream] += chunk.length;
        if (lengths[stream] > maxBuffer) {
          failure = Object.assign(
            new RangeError(stream + " maxBuffer length exceeded"),
            { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
          );
          child.kill("SIGKILL");
        }
      });
    child.on("error", (error) => {
      failure ??= error;
    });
    child.once(
      "close",
      (code: number | null, signal: NodeJS.Signals | null) => {
        const output = {
          stdout: Buffer.concat(buffers.stdout).toString("utf8"),
          stderr: Buffer.concat(buffers.stderr).toString("utf8"),
        };
        if (failure || code !== 0) {
          reject(
            Object.assign(
              failure ??
                new Error(
                  `Command failed: ${[command, ...args].join(" ")}\n${output.stderr}`,
                ),
              {
                ...output,
                ...(failure ? {} : { code }),
                signal,
                killed: signal !== null,
                cmd: [command, ...args].join(" "),
              },
            ),
          );
        } else resolve(output);
      },
    );
  });
}

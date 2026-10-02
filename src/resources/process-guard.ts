import {
  fork,
  type ChildProcess,
  type ChildProcessEventMap,
  type ForkOptions,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PassThrough, Writable } from "node:stream";
import { createWindowsJob, type WindowsJob } from "./windows-job.js";
import type { GuardReportTarget } from "./guard-report.js";

export interface GuardSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: readonly ["pipe" | "ignore", "pipe", "pipe"];
}
/** The shared public process surface used by direct and guarded shell launches. */
export interface CommandProcess extends Pick<
  ChildProcess,
  "pid" | "stdin" | "stdout" | "stderr" | "kill"
> {
  on<E extends keyof ChildProcessEventMap>(
    event: E,
    listener: (...args: ChildProcessEventMap[E]) => void,
  ): void;
  once<E extends keyof ChildProcessEventMap>(
    event: E,
    listener: (...args: ChildProcessEventMap[E]) => void,
  ): void;
}
export type GuardRequest =
  | {
      type: "spawn";
      id: number;
      command: string;
      args: string[];
      options: GuardSpawnOptions;
    }
  | { type: "stdin"; id: number; data?: string; end?: boolean }
  | { type: "kill"; id: number; signal: NodeJS.Signals }
  | { type: "ack"; id: number; stream: "stdout" | "stderr" }
  | { type: "shutdown" };
export type GuardResponse =
  | { type: "warning"; message: string }
  | { type: "spawn"; id: number; pid: number }
  | { type: "data"; id: number; stream: "stdout" | "stderr"; data: string }
  | { type: "error"; id: number; message: string; code?: string }
  | {
      type: "close";
      id: number;
      code: number | null;
      signal: NodeJS.Signals | null;
    };

/** ChildProcess-compatible subset. Descendants in the command process group are
 * tracked until they exit and killed when their owner disconnects on POSIX. Windows
 * uses a dedicated command owner and Job Object when available, with
 * best-effort taskkill when native protection is unavailable. Programs outside the group
 * or job are outside this mechanism.
 */
export class GuardedChild extends EventEmitter {
  pid: number | undefined;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable | null;
  closed = false;

  constructor(
    readonly id: number,
    private readonly send: (
      message: GuardRequest,
      callback?: (error: Error | null) => void,
    ) => void,
    pipeInput: boolean,
  ) {
    super();
    this.stdin = pipeInput
      ? new Writable({
          write: (chunk: Buffer, _encoding, callback) =>
            send(
              { type: "stdin", id, data: chunk.toString("base64") },
              callback,
            ),
          final: (callback) => send({ type: "stdin", id, end: true }, callback),
        })
      : null;
    this.stdin?.on("error", () => {});
  }

  kill(signal: NodeJS.Signals = "SIGKILL"): boolean {
    if (this.closed) return false;
    this.send({ type: "kill", id: this.id, signal });
    return true;
  }

  finish(code: number | null, signal: NodeJS.Signals | null) {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    this.stdin?.destroy();
    this.emit("close", code, signal);
  }
}

/** Independent helper per research runtime; survives owner SIGKILL long enough
 * to terminate command groups on POSIX. Windows uses a Job Object when available
 * and otherwise falls back to taskkill. Not an Agent or a persistent service.
 */
export class ProcessGuard {
  private readonly helper: ChildProcess;
  private readonly children = new Map<number, GuardedChild>();
  private nextId = 1;
  private closing = false;
  private failure: Error | undefined;
  private readonly exited: Promise<void>;
  private job?: WindowsJob;
  private helperExited = false;
  private closeRequested = false;
  private cleanupError?: Error;

  constructor(
    options: {
      commandOwner?: boolean;
      report?: GuardReportTarget;
      onWarning?: (message: string) => void;
    } = {},
  ) {
    const compiled = new URL("./process-guard-main.js", import.meta.url);
    const entry = existsSync(compiled)
      ? compiled
      : new URL("./process-guard-main.ts", import.meta.url);
    const forkOptions = {
      // Survive the Agent's death to run fallback cleanup as well. Windows
      // non-detached children may otherwise die in libuv's own Job first.
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: entry.pathname.endsWith(".ts") ? ["--import", "tsx"] : [],
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key !== "EVORESEARCH_RUNNER_TOKEN",
        ),
      ),
    } satisfies ForkOptions & Pick<SpawnOptions, "windowsHide">;
    this.helper = fork(
      fileURLToPath(entry),
      [
        ...(options.commandOwner ? ["--command-owner"] : []),
        ...(options.report ? ["--report", JSON.stringify(options.report)] : []),
      ],
      forkOptions,
    );
    if (options.commandOwner && this.helper.pid) {
      let job: WindowsJob | undefined;
      try {
        job = createWindowsJob();
        job?.assign(this.helper.pid);
        this.job = job;
      } catch (error) {
        job?.close();
        const message =
          "Windows command Job unavailable; using best-effort taskkill cleanup: " +
          String(error);
        if (options.onWarning) options.onWarning(message);
        else
          process.emitWarning(message, { code: "EVORESEARCH_PROCESS_GUARD" });
      }
    }
    // No spawn request is sent until assignment above has completed. The
    // helper only starts experiments in response to those requests.
    this.helper.on("message", (message: GuardResponse) =>
      this.receive(message),
    );
    this.helper.on("error", (error) => {
      this.failure = error;
    });
    this.exited = new Promise((resolve) => {
      this.helper.once("close", () => {
        this.helperExited = true;
        void this.finishHelperExit().finally(resolve);
      });
    });
  }

  private async finishHelperExit(): Promise<void> {
    const expected = this.closing && !!this.job;
    if (this.job) {
      try {
        // Also reap descendants if the command relay itself crashed.
        this.job.terminate();
        const deadline = performance.now() + 5_000;
        while (this.job.activeProcesses() !== 0) {
          if (performance.now() >= deadline)
            throw new Error("Windows command Job cleanup timed out");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } catch (error) {
        this.cleanupError = error as Error;
      } finally {
        try {
          this.job.close();
        } catch (error) {
          this.cleanupError ??= error as Error;
        }
      }
    }
    for (const child of this.children.values()) {
      if (!expected || this.cleanupError) {
        const verifiedJob = !!this.job && !this.cleanupError;
        child.emit(
          "error",
          Object.assign(
            this.cleanupError ??
              this.failure ??
              new Error(
                verifiedJob
                  ? "Command relay exited unexpectedly; its Windows Job has been cleaned up"
                  : "Process guard exited before command cleanup could be confirmed",
              ),
            {
              code: verifiedJob
                ? "COMMAND_RELAY_EXITED"
                : "PROCESS_EXIT_UNCONFIRMED",
            },
          ),
        );
      }
      child.finish(null, this.closeRequested ? "SIGKILL" : null);
    }
    this.children.clear();
    this.closing = true;
  }

  private async finishCommand(
    message: Extract<GuardResponse, { type: "close" }>,
    child: GuardedChild,
  ): Promise<void> {
    try {
      // The relay is the single remaining member on natural completion.
      // A shell's exit alone says nothing about redirected descendants.
      while (
        this.job &&
        !this.helperExited &&
        !this.closing &&
        this.job.activeProcesses() > 1
      )
        await new Promise((resolve) => setTimeout(resolve, 25));
      if (this.helperExited || this.closing) return;
      child.finish(message.code, message.signal);
      this.children.delete(message.id);
    } catch (error) {
      this.cleanupError = error as Error;
      child.emit(
        "error",
        Object.assign(error as Error, { code: "PROCESS_EXIT_UNCONFIRMED" }),
      );
      void this.close().catch(() => {});
    }
  }

  get pid(): number | undefined {
    return this.helper.pid;
  }

  spawn(
    command: string,
    args: readonly string[],
    options: GuardSpawnOptions = {},
  ): GuardedChild {
    if (this.closing) throw new Error("Experiment process guard is closing");
    const id = this.nextId++;
    const child = new GuardedChild(
      id,
      (message, callback) => this.send(message, callback),
      options.stdio?.[0] === "pipe",
    );
    this.children.set(id, child);
    queueMicrotask(() => {
      if (this.closing) {
        child.emit("error", new Error("Experiment process guard is closing"));
        child.finish(null, null);
        this.children.delete(id);
      } else
        this.send({ type: "spawn", id, command, args: [...args], options });
    });
    return child;
  }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closing = true;
      this.closeRequested = true;
      if (this.job) {
        try {
          this.job.terminate();
        } catch (error) {
          this.cleanupError = error as Error;
          this.send({ type: "shutdown" });
        }
      } else this.send({ type: "shutdown" });
    }
    await this.exited;
    if (this.cleanupError) throw this.cleanupError;
  }

  private send(
    message: GuardRequest,
    callback?: (error: Error | null) => void,
  ) {
    if (!this.helper.connected) {
      callback?.(new Error("Experiment process guard is disconnected"));
      return;
    }
    this.helper.send(message, (error) => {
      callback?.(error ?? null);
      if (error) {
        this.failure = error;
        if (this.helper.connected) this.helper.disconnect();
      }
    });
  }

  private receive(message: GuardResponse) {
    if (message.type === "warning") {
      process.emitWarning(message.message, {
        code: "EVORESEARCH_PROCESS_GUARD",
      });
      return;
    }
    const child = this.children.get(message.id);
    if (!child || child.closed) return;
    switch (message.type) {
      case "spawn":
        child.pid = message.pid;
        child.emit("spawn");
        break;
      case "data": {
        const stream = child[message.stream];
        const ack = () =>
          this.send({ type: "ack", id: message.id, stream: message.stream });
        if (stream.write(Buffer.from(message.data, "base64"))) ack();
        else stream.once("drain", ack);
        break;
      }
      case "error":
        child.emit(
          "error",
          Object.assign(new Error(message.message), { code: message.code }),
        );
        break;
      case "close":
        if (this.job) void this.finishCommand(message, child);
        else {
          child.finish(message.code, message.signal);
          this.children.delete(message.id);
        }
        break;
    }
  }
}

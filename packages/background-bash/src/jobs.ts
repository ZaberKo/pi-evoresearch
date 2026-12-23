import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { executeShell } from "./shell-process.js";
import { ProcessGuard } from "./resources/process-guard.js";
import { executionErrorText, rawError } from "./error-text.js";
import { atomicWrite, errorMessage, hash, id } from "./util.js";

export type JobStatus =
  | "queued"
  | "running"
  | "finishing"
  | "stopping"
  | "succeeded"
  | "failed"
  | "stopped"
  | "timed_out"
  | "interrupted";
export const finished = (status: JobStatus) =>
  ["succeeded", "failed", "stopped", "timed_out", "interrupted"].includes(
    status,
  );

export function executionTimeoutMessage(seconds?: number): string {
  const limit = seconds === undefined ? "" : ` (${seconds}s)`;
  return `Command exceeded the execution timeout${limit}.`;
}

export interface BashInput {
  command: string;
  cwd?: string;
  description?: string;
  wait?: number | null;
  timeout?: number;
}
export interface JobRecord {
  job_id: string;
  session_id: string;
  command: string;
  cwd: string;
  description?: string;
  status: JobStatus;
  created_at: string;
  finished_at?: string;
  timeout?: number;
  exit_code?: number | null;
  error?: string;
  stop_reason?: string;
  log?: string;
  background: boolean;
}
export interface JobExecution {
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
  phase: (status: "queued" | "running" | "finishing") => Promise<void>;
  allocated: (fields: object, log: string) => Promise<void>;
  exited: (code: number | null) => void;
  terminationError: (error: Error) => void;
}
export type JobExecutor = (
  input: BashInput & { cwd: string },
  execution: JobExecution,
) => Promise<{ exitCode: number | null; timedOut?: boolean }>;
/** An integration can delegate a command to its own executor (e.g. a scheduler).
 * It owns log allocation and may add its own fields to the saved task.
 */
export interface JobAdapter {
  flag?: { name: string; description: string };
  prepare(
    input: BashInput,
  ): { execute: JobExecutor; fields: object } | undefined;
}
interface Job {
  custom: boolean;
  record: JobRecord;
  controller: AbortController;
  done: Promise<void>;
  writes: Promise<void>;
  settled: boolean;
}

/** Waiting never owns the execution. Cancelling a query only stops that query. */
async function waitFor(
  done: Promise<void>,
  seconds: number | null,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (seconds === 0) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal!.reason ?? new Error("aborted"));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Node timers overflow above ~24.8 days; long finite waits use chunks.
    let remaining = seconds;
    const schedule = () => {
      if (remaining === null) return;
      const chunk = Math.min(remaining, 2_147_483);
      remaining -= chunk;
      timer = setTimeout(() => {
        if (remaining !== null && remaining > 0) schedule();
        else {
          cleanup();
          resolve();
        }
      }, chunk * 1000);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    signal?.addEventListener("abort", abort, { once: true });
    schedule();
    void done.then(
      () => {
        cleanup();
        resolve();
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private guard: ProcessGuard | undefined;
  private closing = false;
  private loading: Promise<void> | undefined;
  readonly directory: string;

  constructor(
    private readonly options: {
      root: string;
      sessionId: string;
      guard?: ProcessGuard;
      shellPath?: () => string | undefined;
      adapter?: JobAdapter;
      prepareEnv?: (env: NodeJS.ProcessEnv) => void;
      onChange?: () => void;
      onError?: (error: unknown) => void;
    },
  ) {
    this.directory = resolve(options.root, hash(options.sessionId));
  }

  private persist(
    job: Job,
    failure = "Cannot save task record.",
  ): Promise<void> {
    const text = JSON.stringify(job.record, null, 2) + "\n";
    const write = job.writes.then(() =>
      atomicWrite(resolve(this.directory, job.record.job_id, "job.json"), text),
    );
    // Notify the owner immediately; allow only its best-effort shutdown writes to drain.
    job.writes = write.catch((error) => {
      this.options.onError?.(error);
    });
    return write.catch((error) => {
      throw new Error(failure + "\n" + rawError(error), { cause: error });
    });
  }

  private load(): Promise<void> {
    return (this.loading ??= (async () => {
      await mkdir(this.directory, { recursive: true });
      for (const entry of await readdir(this.directory, {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory() || !/^job_[a-z0-9]{12}$/.test(entry.name))
          continue;
        let raw: string;
        try {
          raw = await readFile(
            resolve(this.directory, entry.name, "job.json"),
            "utf8",
          );
        } catch (error) {
          // A crash can leave the atomic-write directory before registration.
          // No command is launched until job.json has been committed.
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        const record = JSON.parse(raw) as JobRecord;
        if (
          record.job_id !== entry.name ||
          record.session_id !== this.options.sessionId ||
          typeof record.command !== "string" ||
          typeof record.cwd !== "string" ||
          ![
            "queued",
            "running",
            "finishing",
            "stopping",
            "succeeded",
            "failed",
            "stopped",
            "timed_out",
            "interrupted",
          ].includes(record.status)
        )
          throw new Error("Invalid background job record: " + entry.name);
        const job: Job = {
          custom: false,
          record,
          controller: new AbortController(),
          done: Promise.resolve(),
          writes: Promise.resolve(),
          settled: true,
        };
        this.jobs.set(record.job_id, job);
        if (!finished(record.status)) {
          record.status = "interrupted";
          record.finished_at = new Date().toISOString();
          record.error =
            "The owning Pi runtime ended without recording completion. This command has not been restarted.";
          // Historical interruptions remain inspectable without unsolicited wake-ups.
          record.background = false;
          await this.persist(job);
        }
      }
    })().catch((error) => {
      throw new Error(
        "Cannot load background tasks.\n" + executionErrorText(error),
        { cause: error },
      );
    }));
  }

  async start<Input extends BashInput>(
    input: Input,
    cwd: string,
    signal?: AbortSignal,
    env?: NodeJS.ProcessEnv,
  ) {
    const wait = input.wait === undefined ? 3 : input.wait;
    if (wait !== null && (!Number.isFinite(wait) || wait < 0))
      throw new Error(
        "wait must be a finite non-negative number of seconds or null.",
      );
    if (typeof input.command !== "string" || !input.command.trim())
      throw new Error("command must not be empty.");
    if (input.command.includes("\0") || input.cwd?.includes("\0"))
      throw new Error("command and cwd must not contain NUL characters.");
    if (
      input.timeout !== undefined &&
      (!Number.isFinite(input.timeout) || input.timeout <= 0)
    )
      throw new Error(
        "timeout must be a positive number of seconds; omit it for no additional limit.",
      );
    const custom = this.options.adapter?.prepare(input);
    signal?.throwIfAborted();
    await this.load();
    if (this.closing)
      throw new Error(
        "This session is closing. Background tasks are no longer available.",
      );
    const environment = this.environment(env);
    const jobId = "job_" + id();
    const record: JobRecord = {
      ...custom?.fields,
      job_id: jobId,
      session_id: this.options.sessionId,
      command: input.command,
      cwd: resolve(cwd, input.cwd ?? "."),
      description: input.description,
      timeout: input.timeout,
      status: "queued",
      created_at: new Date().toISOString(),
      log: custom ? undefined : resolve(this.directory, jobId, "output.log"),
      background: false,
    };
    const job: Job = {
      custom: !!custom,
      record,
      controller: new AbortController(),
      done: Promise.resolve(),
      writes: Promise.resolve(),
      settled: false,
    };
    this.jobs.set(jobId, job);
    const abort = () => job.controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const registered = this.persist(job, "Cannot register task.");
    job.done = registered.then(
      () =>
        this.execute(
          job,
          { ...input, cwd: record.cwd },
          environment,
          custom?.execute,
        ),
      (error) => {
        record.status = "failed";
        record.error = errorMessage(error);
        record.finished_at = new Date().toISOString();
        job.settled = true;
      },
    );
    try {
      await registered;
      if (signal?.aborted) abort();
      await waitFor(job.done, wait, signal);
      if (!job.settled) {
        record.background = true;
        await this.persist(job);
      }
      return this.view(job);
    } catch (error) {
      abort();
      await job.done;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  private async execute(
    job: Job,
    input: BashInput & { cwd: string },
    env: NodeJS.ProcessEnv,
    execute?: JobExecutor,
  ): Promise<void> {
    const record = job.record;
    let output: Awaited<ReturnType<typeof open>> | undefined;
    let status: JobStatus = "failed";
    try {
      job.controller.signal.throwIfAborted();
      const execution: JobExecution = {
        signal: job.controller.signal,
        env,
        phase: async (phase) => {
          if (!job.controller.signal.aborted) record.status = phase;
          await this.persist(job);
        },
        allocated: async (fields, log) => {
          Object.assign(record, fields);
          record.log = log;
          await this.persist(job);
        },
        terminationError: (error) => {
          record.error = executionErrorText(error);
          void this.persist(job).catch(() => {});
        },
        exited: (code) => {
          record.exit_code = code;
        },
      };
      let result: {
        exitCode: number | null;
        timedOut?: boolean;
        cancelled?: boolean;
      };
      if (execute) result = await execute(input, execution);
      else {
        try {
          output = await open(record.log!, "wx", 0o600);
        } catch (error) {
          this.options.onError?.(error);
          throw error;
        }
        const guard =
          this.options.guard ??
          (this.guard ??= new ProcessGuard({ env: this.environment() }));
        await execution.phase("running");
        result = await executeShell({
          args: ["-c", input.command],
          cwd: input.cwd,
          env,
          guard,
          shellPath: this.options.shellPath?.(),
          signal: job.controller.signal,
          timeout: () => input.timeout,
          waitForGroup: true,
          onTerminationError: execution.terminationError,
          onData() {}, // Output goes directly to the log, never into a preview.
          writeOutput: async (chunk) => {
            try {
              await output!.writeFile(chunk);
            } catch (error) {
              this.options.onError?.(error);
              throw error;
            }
          },
        });
      }
      record.exit_code = result.exitCode;
      // Custom executors may reject on cancellation. An ordinary shell reports
      // whether the stop actually interrupted it, even if it exited cleanly.
      status = result.cancelled
        ? "stopped"
        : result.timedOut
          ? "timed_out"
          : result.exitCode === 0
            ? "succeeded"
            : "failed";
      if (result.timedOut)
        record.error = executionTimeoutMessage(input.timeout);
    } catch (error) {
      const cleanupFailed = error instanceof Error && "cleanup_error" in error;
      const cancellationConfirmed =
        !cleanupFailed &&
        ((error as { code?: string })?.code === "SHELL_CANCELLED" ||
          ((error as Error)?.name === "AbortError" &&
            record.exit_code === undefined));
      status =
        (error as { code?: string })?.code === "SHELL_TIMEOUT"
          ? "timed_out"
          : "failed";
      const cancelled = cancellationConfirmed && job.controller.signal.aborted;
      if (cancelled) status = "stopped";
      const plainAbort =
        error === job.controller.signal.reason ||
        errorMessage(error) === "aborted";
      if (!cancelled || !plainAbort) record.error = executionErrorText(error);
    } finally {
      if (output) {
        const logFailure = (action: "save" | "close", error: unknown) => {
          status = "failed";
          record.error = [
            record.error,
            `Cannot ${action} command log.`,
            rawError(error),
          ]
            .filter(Boolean)
            .join("\n");
          this.options.onError?.(error);
        };
        try {
          await output.sync();
        } catch (error) {
          logFailure("save", error);
        } finally {
          await output.close().catch((error) => logFailure("close", error));
        }
      }
      record.status = status;
      record.finished_at = new Date().toISOString();
      try {
        await this.persist(job);
      } catch (error) {
        record.status = "failed";
        record.error = errorMessage(error);
      }
      job.settled = true;
      this.options.onChange?.();
    }
  }

  private environment(source = process.env): NodeJS.ProcessEnv {
    const env = { ...source };
    this.options.prepareEnv?.(env);
    return env;
  }
  activeCount(): number {
    return [...this.jobs.values()].filter((job) => !job.settled).length;
  }
  hasCustomJobs(): boolean {
    return [...this.jobs.values()].some((job) => job.custom && !job.settled);
  }
  pending(): string[] {
    return [...this.jobs.values()]
      .filter((job) => job.record.background && job.settled)
      .map((job) => job.record.job_id);
  }
  async list(includeFinished = false): Promise<JobRecord[]> {
    await this.load();
    const active: JobRecord[] = [];
    const completed: JobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (!job.settled || !finished(job.record.status))
        active.push(this.view(job));
      else if (includeFinished) completed.push(this.view(job));
    }
    completed.sort((a, b) =>
      (b.finished_at ?? b.created_at).localeCompare(
        a.finished_at ?? a.created_at,
      ),
    );
    return active.concat(completed);
  }
  private async job(jobId: string): Promise<Job> {
    await this.load();
    const job = this.jobs.get(jobId);
    if (!job)
      throw new Error(
        `Unknown task in this session: ${jobId}. Use bash_job({action: "list", include_finished: true}) to find task IDs.`,
      );
    return job;
  }
  async get(jobId: string, wait = 0, signal?: AbortSignal) {
    if (!Number.isFinite(wait) || wait < 0)
      throw new Error("wait must be a finite non-negative number of seconds.");
    const job = await this.job(jobId);
    await waitFor(job.done, wait, signal);
    return this.view(job);
  }
  async stop(jobId: string, signal?: AbortSignal) {
    const job = await this.job(jobId);
    if (!finished(job.record.status)) {
      job.record.status = "stopping";
      job.record.stop_reason = "Stop requested via bash_job.";
      job.controller.abort();
      await waitFor(job.done, 30, signal);
    } else if (!job.settled) await waitFor(job.done, 30, signal);
    return this.view(job);
  }
  private view(job: Job): JobRecord {
    return {
      ...job.record,
      status:
        !job.settled && finished(job.record.status)
          ? ("finishing" as const)
          : job.record.status,
    };
  }
  async close(reason = "Owning session closed."): Promise<void> {
    this.closing = true;
    for (const job of this.jobs.values())
      if (!finished(job.record.status)) {
        job.record.stop_reason ??= reason;
        job.controller.abort();
      }
    await Promise.all([...this.jobs.values()].map((job) => job.done));
    await this.guard?.close();
  }
}

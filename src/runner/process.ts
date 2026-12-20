import type { ReviewerBackground } from "../pi/context.js";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { spawnRuntimeProcess } from "../process/spawn.js";
import { sleep } from "../util.js";
import { processIdentity } from "../process/identity.js";
import { inspectProcess } from "../process/state.js";
import {
  databaseGuardReport,
  readGuardCleanup,
  type GuardCleanupResult,
} from "../resources/guard-report.js";
import {
  RemoteSession,
  type RoleProcessEvent,
  type RoleProcessRequest,
} from "./process-session.js";
import { supervisorChannel, type Submit, type Compact } from "./rpc.js";
import type { RoleProcessOptions } from "./process-entry.js";

export async function launchRoleProcess(
  options: RoleProcessOptions,
  lifecycle: {
    submit: Submit;
    onCompact?: (send: Compact) => void;
    directory: string;
    cwd?: string;
    signal: AbortSignal;
    registered(pid: number, identity: string): void;
    exited?(at: number): void;
    onReviewerContext?(context: ReviewerBackground): void;
    guardRegistered?(pid: number, identity: string | null): void;
    cleanupStarted?(cleanup: Promise<GuardCleanupResult>): void;
  },
): Promise<{
  session: RemoteSession;
  done: Promise<void>;
  cleanup: Promise<GuardCleanupResult>;
}> {
  const logDirectory = join(lifecycle.directory, "logs");
  await mkdir(logDirectory, { recursive: true });
  const log = await open(
    join(
      logDirectory,
      `${options.role}-${options.workerId ?? options.researchId}-${options.nonce}.log`,
    ),
    "a",
    0o600,
  );
  let spawned: ReturnType<typeof spawnRuntimeProcess>;
  try {
    spawned = spawnRuntimeProcess("role", {
      logFd: log.fd,
      cwd: lifecycle.cwd ?? lifecycle.directory,
    });
  } catch (error) {
    await log.close();
    throw error;
  }
  // A failed spawn can emit error and close on the very next tick.
  // Install both listeners before awaiting even the parent's log close.
  const { child, start } = spawned;
  const compact = supervisorChannel(child, lifecycle.submit);
  const session = new RemoteSession(options.nonce, child);
  const guardReport = databaseGuardReport(
    options.dbPath,
    options.role,
    options.workerId ?? options.researchId,
    options.nonce,
  );
  let guardPid: number | undefined;
  let guardStart: string | null = null;
  let bootstrapFailed = false;
  let resolveCleanup!: (result: GuardCleanupResult) => void;
  const cleanup = new Promise<GuardCleanupResult>((resolve) => {
    resolveCleanup = resolve;
  });
  lifecycle.cleanupStarted?.(cleanup);
  const inspectCleanup = async (): Promise<GuardCleanupResult> => {
    if (!guardPid)
      return {
        cleanup:
          bootstrapFailed || !initialized
            ? { status: "confirmed" }
            : {
                status: "unconfirmed",
                error:
                  "Agent exited before ProcessGuard registration; cleanup could not be verified",
              },
      };
    const deadline = performance.now() + 12_000;
    while ((await inspectProcess(guardPid, guardStart)) !== "exited") {
      if (performance.now() >= deadline)
        return {
          cleanup: {
            status: "unconfirmed",
            error: `ProcessGuard PID ${guardPid} did not finish cleanup within 12 seconds`,
          },
        };
      await sleep(50);
    }
    return readGuardCleanup(guardReport, guardPid);
  };
  let reportedError: string | undefined;
  let lifecycleError: string | undefined;
  let completed = false;
  let initialized = false;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (!initialized) child.kill("SIGTERM");
    else if (child.connected)
      child.send(
        {
          type: "role_abort",
          reason: String(lifecycle.signal.reason ?? "Research stopped"),
        } satisfies RoleProcessRequest,
        () => {},
      );
    forceTimer ??= setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
    }, 4_000);
  };
  const done = new Promise<void>((resolve, reject) => {
    child.on(
      "message",
      (
        message: RoleProcessEvent | { type: "bootstrap_error"; error: string },
      ) => {
        try {
          if (!message?.type) return;
          if (message.type === "bootstrap_error") {
            bootstrapFailed = true;
            reportedError = message.error;
          } else if (message.type === "role_ready") {
            lifecycle.onCompact?.(compact);
            guardPid = message.guard_pid;
            guardStart = message.guard_start_identity;
            lifecycle.guardRegistered?.(
              message.guard_pid,
              message.guard_start_identity,
            );
            if (lifecycle.signal.aborted) abort();
          } else if (message.type === "role_complete") {
            completed = true;
            reportedError = message.error;
          } else if (message.type === "reviewer_context") {
            lifecycle.onReviewerContext?.(message.context);
          } else session.receive(message);
        } catch (error) {
          lifecycleError ??= `Failed to handle Agent ${message.type}: ${error instanceof Error ? error.message : String(error)}`;
          abort();
        }
      },
    );
    child.once("error", (error) => {
      reportedError = error.message;
    });
    child.once("exit", () => {
      try {
        lifecycle.exited?.(Date.now());
      } catch (error) {
        // A persistence failure must not escape the process event handler or
        // prevent close from completing session and ProcessGuard cleanup.
        lifecycleError ??= `Failed to record Agent process exit: ${error instanceof Error ? error.message : String(error)}`;
      }
    });
    child.once("close", (code, signal) => {
      lifecycle.signal.removeEventListener("abort", abort);
      if (forceTimer) clearTimeout(forceTimer);
      if (killTimer) clearTimeout(killTimer);
      session.close();
      void inspectCleanup().then(resolveCleanup, (error) =>
        resolveCleanup({
          cleanup: { status: "unconfirmed", error: String(error) },
        }),
      );
      if (
        !lifecycleError &&
        (lifecycle.signal.aborted ||
          (completed && !reportedError && code === 0))
      )
        resolve();
      else
        reject(
          new Error(
            [reportedError, lifecycleError].filter(Boolean).join("\n") ||
              `Agent process exited unexpectedly (${signal ?? code ?? "unknown"})`,
          ),
        );
    });
  });
  // Attach before awaiting PID identity so startup failures cannot go unhandled.
  void done.catch(() => {});
  lifecycle.signal.addEventListener("abort", abort, { once: true });
  try {
    await log.close();
    if (!child.pid) {
      await done;
      throw new Error("Agent process did not start");
    }
    const identity = await processIdentity(child.pid);
    if (!identity) throw new Error("Cannot verify Agent process identity");
    lifecycle.registered(child.pid, identity);
    if (lifecycle.signal.aborted) abort();
    else {
      initialized = true;
      start({ ...options, guardReport });
    }
  } catch (error) {
    if (child.pid) child.kill("SIGKILL");
    await done.catch(() => {});
    throw error;
  }
  return { session, done, cleanup };
}

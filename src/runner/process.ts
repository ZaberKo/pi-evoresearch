import type { ReviewerBackground } from "../pi/context.js";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { spawnRuntimeProcess } from "../process/spawn.js";
import { processIdentity, sleep } from "../util.js";
import { researchOwnerState } from "../supervisor/lifecycle.js";
import {
  readGuardCleanup,
  roleGuardReport,
  type GuardCleanup,
} from "../resources/guard-report.js";
import {
  RemoteSession,
  type RoleProcessEvent,
  type RoleProcessRequest,
} from "./process-session.js";
import type { RoleProcessOptions } from "./process-entry.js";

export async function launchRoleProcess(
  options: RoleProcessOptions,
  lifecycle: {
    directory: string;
    cwd?: string;
    signal: AbortSignal;
    registered(pid: number, identity: string): void;
    onReviewerContext?(context: ReviewerBackground): void;
    guardRegistered?(pid: number, identity: string | null): void;
    cleanupStarted?(cleanup: Promise<GuardCleanup>): void;
  },
): Promise<{
  session: RemoteSession;
  done: Promise<void>;
  cleanup: Promise<GuardCleanup>;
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
  } finally {
    await log.close();
  }
  const { child, start } = spawned;
  const session = new RemoteSession(options.nonce, child);
  const guardReport = roleGuardReport(
    lifecycle.directory,
    options.role,
    options.workerId ?? options.researchId,
    options.nonce,
  );
  let guardPid: number | undefined;
  let guardStart: string | null = null;
  let bootstrapFailed = false;
  let resolveCleanup!: (result: GuardCleanup) => void;
  const cleanup = new Promise<GuardCleanup>((resolve) => {
    resolveCleanup = resolve;
  });
  lifecycle.cleanupStarted?.(cleanup);
  const inspectCleanup = async (): Promise<GuardCleanup> => {
    if (!guardPid)
      return bootstrapFailed || !initialized
        ? { status: "confirmed" }
        : {
            status: "unconfirmed",
            error:
              "Agent exited before ProcessGuard registration; cleanup could not be verified",
          };
    const deadline = Date.now() + 12_000;
    while (
      (await researchOwnerState({
        process_id: guardPid,
        process_start_identity: guardStart,
      })) !== "stopped"
    ) {
      if (Date.now() >= deadline)
        return {
          status: "unconfirmed",
          error: `ProcessGuard PID ${guardPid} did not finish cleanup within 12 seconds`,
        };
      await sleep(50);
    }
    return readGuardCleanup(guardReport, guardPid);
  };
  let reportedError: string | undefined;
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
        if (message.type === "bootstrap_error") {
          bootstrapFailed = true;
          reportedError = message.error;
        } else if (message.type === "role_ready") {
          guardPid = message.guard_pid;
          guardStart = message.guard_start;
          lifecycle.guardRegistered?.(message.guard_pid, message.guard_start);
          if (lifecycle.signal.aborted) abort();
        } else if (message.type === "role_complete") {
          completed = true;
          reportedError = message.error;
        } else if (message.type === "reviewer_context") {
          lifecycle.onReviewerContext?.(message.context);
        } else session.receive(message);
      },
    );
    child.once("error", (error) => {
      reportedError = error.message;
    });
    child.once("close", (code, signal) => {
      lifecycle.signal.removeEventListener("abort", abort);
      if (forceTimer) clearTimeout(forceTimer);
      if (killTimer) clearTimeout(killTimer);
      session.close();
      void inspectCleanup().then(resolveCleanup, (error) =>
        resolveCleanup({ status: "unconfirmed", error: String(error) }),
      );
      if (
        lifecycle.signal.aborted ||
        (completed && !reportedError && code === 0)
      )
        resolve();
      else
        reject(
          new Error(
            reportedError ??
              `Agent process exited unexpectedly (${signal ?? code ?? "unknown"})`,
          ),
        );
    });
  });
  // Attach before awaiting PID identity so startup failures cannot go unhandled.
  void done.catch(() => {});
  lifecycle.signal.addEventListener("abort", abort, { once: true });
  try {
    if (!child.pid) throw new Error("Agent process did not start");
    const identity = await processIdentity(child.pid);
    if (!identity) throw new Error("Cannot verify Agent process identity");
    lifecycle.registered(child.pid, identity);
    if (lifecycle.signal.aborted) abort();
    else {
      initialized = true;
      start({ ...options, guardReport });
    }
  } catch (error) {
    child.kill("SIGKILL");
    await done.catch(() => {});
    throw error;
  }
  return { session, done, cleanup };
}

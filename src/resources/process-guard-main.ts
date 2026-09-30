import { spawn, type ChildProcess } from "node:child_process";
import {
  ProcessGuard,
  type GuardedChild,
  type GuardRequest,
  type GuardResponse,
} from "./process-guard.js";
import { inspectProcessGroup, terminateProcessTree } from "./process-group.js";
import { protectWindowsProcessTree } from "./windows-job.js";
import { writeGuardReport, type GuardReportTarget } from "./guard-report.js";

if (!process.send)
  throw new Error("Process guard requires a private owner IPC channel");

// Complete registration before installing the spawn listener. The Node helper
// has not started any experiment yet, so descendants cannot escape a late attach.
const commandOwner = process.argv.includes("--command-owner");
let windowsJob: ReturnType<typeof protectWindowsProcessTree>;
try {
  if (!commandOwner) windowsJob = protectWindowsProcessTree();
} catch (error) {
  if (process.connected)
    process.send(
      {
        type: "warning",
        message:
          "Windows Job Object unavailable; using best-effort taskkill cleanup: " +
          String(error),
      } satisfies GuardResponse,
      () => {},
    );
}

const reportIndex = process.argv.indexOf("--report");
const report: GuardReportTarget | undefined =
  reportIndex < 0 ? undefined : JSON.parse(process.argv[reportIndex + 1]!);
const cleanupErrors: string[] = [];
const pendingKills = new Set<Promise<void>>();
let confirmed = false;
process.once("exit", () => {
  if (report) {
    try {
      writeGuardReport(report, {
        pid: process.pid,
        confirmed,
        errors: cleanupErrors,
      });
    } catch {
      /* Missing receipt is treated as unconfirmed by the Supervisor. */
    }
  }
});
const children = new Map<number, ChildProcess | GuardedChild>();
const commandOwners = new WeakMap<ChildProcess | GuardedChild, ProcessGuard>();
let shuttingDown = false;
let pendingSends = 0;
let shutdownPoll: ReturnType<typeof setTimeout> | undefined;
let shutdownTimer: ReturnType<typeof setTimeout> | undefined;

function killGroup(
  child: ChildProcess | GuardedChild,
  signal: NodeJS.Signals = "SIGKILL",
) {
  const owner = commandOwners.get(child);
  const killing = owner
    ? owner.close()
    : child.pid
      ? terminateProcessTree(child.pid, signal)
      : Promise.resolve();
  pendingKills.add(killing);
  void killing
    .catch((error) => {
      cleanupErrors.push(String(error));
      const id = [...children].find(([, entry]) => entry === child)?.[0];
      if (id !== undefined)
        send({
          type: "error",
          id,
          message: String(error),
          code: "PROCESS_TERMINATION_FAILED",
        });
    })
    .finally(() => {
      pendingKills.delete(killing);
      finishShutdown();
    });
}
function send(message: GuardResponse) {
  if (!process.connected) return;
  pendingSends++;
  try {
    process.send!(message, (error: Error | null) => {
      pendingSends--;
      if (error) shutdown();
      finishShutdown();
    });
  } catch {
    pendingSends--;
    shutdown();
  }
}
function finishShutdown() {
  if (!shuttingDown || children.size || pendingSends || pendingKills.size)
    return;
  if (windowsJob) {
    try {
      // Per-command Jobs should already be empty. If a downgraded command
      // left descendants, do not write a successful receipt before Job close.
      if (windowsJob.activeProcesses() > 1) {
        shutdownPoll ??= setTimeout(() => {
          shutdownPoll = undefined;
          finishShutdown();
        }, 25);
        return;
      }
    } catch (error) {
      cleanupErrors.push(String(error));
    }
  }
  confirmed = cleanupErrors.length === 0;
  if (shutdownPoll) clearTimeout(shutdownPoll);
  if (shutdownTimer) clearTimeout(shutdownTimer);
  process.exit(0);
}
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children.values()) {
    killGroup(child);
    child.stdout?.resume();
    child.stderr?.resume();
  }
  shutdownTimer = setTimeout(
    () => {
      cleanupErrors.push(
        "Process cleanup timed out; remaining descendants are unconfirmed",
      );
      process.exit(1);
    },
    process.platform === "win32" ? (commandOwner ? 6500 : 11500) : 2000,
  );
  finishShutdown();
}
process.on("disconnect", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGHUP", shutdown);
process.on("SIGQUIT", shutdown);
process.on("uncaughtException", () => {
  for (const child of children.values()) killGroup(child);
  process.exit(1);
});
process.on("message", (message: GuardRequest) => {
  if (shuttingDown || !process.connected) {
    shutdown();
    return;
  }
  if (message.type === "shutdown") {
    shutdown();
    return;
  }
  if (message.type !== "spawn") {
    const child = children.get(message.id);
    if (!child) return;
    if (message.type === "kill") killGroup(child, message.signal);
    else if (message.type === "ack") child[message.stream]?.resume();
    else if (message.type === "stdin") {
      if (message.data !== undefined)
        child.stdin?.write(Buffer.from(message.data, "base64"));
      if (message.end) child.stdin?.end();
    }
    return;
  }
  try {
    // No IPC fd reaches the experiment. Closing the owner connection can therefore
    // be detected even if experiments keep running after the owner's death.
    // Each Windows command gets an owner which joins its Job before spawning.
    // This removes the race of assigning an already-running command to a Job.
    const owner =
      process.platform === "win32" && !commandOwner
        ? new ProcessGuard({
            commandOwner: true,
            onWarning: (message) => send({ type: "warning", message }),
          })
        : undefined;
    const child = owner
      ? owner.spawn(message.command, message.args, message.options)
      : spawn(message.command, message.args, {
          cwd: message.options.cwd,
          env: message.options.env,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: [message.options.stdio?.[0] ?? "ignore", "pipe", "pipe"],
        });
    if (owner) commandOwners.set(child, owner);
    // Registration is synchronous with spawn, before a queued disconnect can run.
    children.set(message.id, child);
    child.stdin?.on("error", () => {});
    child.on("spawn", () =>
      send({ type: "spawn", id: message.id, pid: child.pid! }),
    );
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]?.on("data", (data: Buffer) => {
        // Drain output already written before termination into the owner's log.
        // Shutdown must not wait for an acknowledgement from a paused reader.
        if (!shuttingDown) child[stream]?.pause();
        send({
          type: "data",
          id: message.id,
          stream,
          data: data.toString("base64"),
        });
      });
    }
    child.on("error", (error) => {
      if (
        ["PROCESS_EXIT_UNCONFIRMED", "PROCESS_TERMINATION_FAILED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        cleanupErrors.push(String(error));
      send({
        type: "error",
        id: message.id,
        message: error.message,
        code: (error as NodeJS.ErrnoException).code,
      });
    });
    child.on("close", (code, signal) => {
      void (async () => {
        // A redirected background descendant may outlive its shell and stdio.
        // Retain ownership until the entire group finishes, not just the leader.
        while (child.pid && process.platform !== "win32") {
          const state = await inspectProcessGroup(child.pid);
          if (state === "exited") break;
          if (state === "unknown") {
            cleanupErrors.push("Cannot confirm experiment process group exit");
            killGroup(child);
            send({
              type: "error",
              id: message.id,
              message:
                "Cannot inspect experiment process group; termination requested",
            });
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (owner) await owner.close();
        children.delete(message.id);
        send({ type: "close", id: message.id, code, signal });
        finishShutdown();
      })().catch((error) => {
        cleanupErrors.push(String(error));
        send({
          type: "error",
          id: message.id,
          message: String(error),
          code: "PROCESS_EXIT_UNCONFIRMED",
        });
        shutdown();
      });
    });
  } catch (error) {
    send({ type: "error", id: message.id, message: String(error) });
    send({ type: "close", id: message.id, code: null, signal: null });
  }
});
// Owner may already have died during startup.
if (!process.connected) shutdown();

import { spawn, execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { processIdentity, parseLinuxProcessStat } from "../util.js";
import { readFile, readdir } from "node:fs/promises";
import type { Evaluation } from "../protocol/index.js";
export type ProcessState = "alive" | "exited" | "unknown";
export async function executionProcessState(
  e: Evaluation,
  neverStarted = false,
  inspect = inspectProcessGroup,
): Promise<ProcessState> {
  if (e.pid === null || e.process_start === null)
    return neverStarted && e.status === "starting" ? "exited" : "unknown";
  return inspect(e.pid, e.process_start);
}

/** Detached experiment shells own both their process group and session.
 * A reaped leader does not prove that its background descendants have exited.
 * Zombies cannot execute or hold CPU/GPU reservations.
 */
export async function inspectProcessGroup(
  pid: number,
  start?: string,
): Promise<ProcessState> {
  if (process.platform === "win32") {
    // Windows has no POSIX process groups. Recovery can verify the shell PID;
    // descendants which outlive it are explicitly outside this best-effort mode.
    try {
      process.kill(pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
        ? "exited"
        : "unknown";
    }
    if (start !== undefined) {
      const actual = await processIdentity(pid);
      return actual === null
        ? "unknown"
        : actual === start
          ? "alive"
          : "exited";
    }
    return "alive";
  }
  if (process.platform === "darwin") {
    if (start !== undefined) {
      const actual = await processIdentity(pid);
      if (actual !== null && actual !== start) return "exited";
    }
    try {
      const { stdout } = await promisify(execFile)(
        "/bin/ps",
        ["-axo", "pid=,pgid=,stat="],
        {
          env: { ...process.env, LC_ALL: "C" },
          timeout: 2000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      return inspectPosixGroupListing(stdout, pid);
    } catch {
      return "unknown";
    }
  }
  if (start !== undefined) {
    try {
      const stat = await readFile("/proc/" + pid + "/stat", "utf8");
      const parsed = parseLinuxProcessStat(stat, pid);
      if (!parsed) return "unknown";
      if (parsed.start !== start) return "exited";
      if (parsed.processGroup !== pid || parsed.sessionId !== pid)
        return "unknown";
      if (parsed.state !== "Z" && parsed.state !== "X") return "alive";
    } catch (error) {
      if (
        !["ENOENT", "ESRCH"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return "unknown";
    }
  }
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "exited"
      : "unknown";
  }
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return "unknown";
  }
  const states = await Promise.all(
    entries
      .filter((name) => /^\d+$/.test(name))
      .map(async (name): Promise<ProcessState> => {
        try {
          const stat = await readFile("/proc/" + name + "/stat", "utf8");
          const parsed = parseLinuxProcessStat(stat, Number(name));
          if (!parsed) return "unknown";
          if (
            parsed.processGroup === pid &&
            parsed.sessionId === pid &&
            parsed.state !== "Z" &&
            parsed.state !== "X"
          )
            return "alive";
          return "exited";
        } catch (error) {
          return ["ENOENT", "ESRCH"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
            ? "exited"
            : "unknown";
        }
      }),
  );
  return states.includes("alive")
    ? "alive"
    : states.includes("unknown")
      ? "unknown"
      : "exited";
}

/** macOS ps reports the whole group even after the original shell has exited. */
export function inspectPosixGroupListing(
  text: string,
  group: number,
): ProcessState {
  let uncertain = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    if (
      fields.length < 3 ||
      !/^\d+$/.test(fields[0]!) ||
      !/^\d+$/.test(fields[1]!)
    ) {
      uncertain = true;
      continue;
    }
    if (
      Number(fields[1]) === group &&
      !fields[2]!.startsWith("Z") &&
      !fields[2]!.startsWith("X")
    )
      return "alive";
  }
  return uncertain ? "unknown" : "exited";
}

/** Matches Pi's Windows cancellation strategy; Job Object ownership is not required. */
export function terminateProcessTree(
  pid: number,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn(
        win32.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "taskkill.exe",
        ),
        ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", windowsHide: true },
      );
      killer.once("error", () => {
        try {
          process.kill(pid, signal);
        } catch {}
      });
    } catch {
      try {
        process.kill(pid, signal);
      } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      try {
        process.kill(pid, signal);
      } catch {}
  }
}

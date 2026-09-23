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
export async function terminateProcessTree(
  pid: number,
  signal: NodeJS.Signals = "SIGKILL",
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const complete = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error)
          reject(Object.assign(error, { code: "PROCESS_TERMINATION_FAILED" }));
        else resolve();
      };
      const gone = () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      };
      const fallback = (error: Error) => {
        if (settled) return;
        if (gone()) return complete();
        try {
          process.kill(pid, signal);
        } catch {}
        // Killing the leader alone cannot prove that its tree was cleaned up.
        complete(
          new Error(
            "taskkill could not run; attempted to stop the leader, but descendant cleanup is unconfirmed: " +
              error.message,
          ),
        );
      };
      try {
        const killer = spawn(
          win32.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "taskkill.exe",
          ),
          ["/F", "/T", "/PID", String(pid)],
          { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
        );
        killer.stderr?.on("data", (data: Buffer) => {
          stderr = (stderr + data.toString()).slice(-2048);
        });
        killer.once("error", fallback);
        killer.once("close", (code) => {
          if (settled) return;
          if (code === 0 || gone()) complete();
          else
            complete(
              new Error(
                `taskkill failed (exit ${code ?? "unknown"}): ${stderr.trim() || "No diagnostic output"}`,
              ),
            );
        });
        timer = setTimeout(() => {
          complete(
            new Error(
              "taskkill did not finish within 5 seconds; process cleanup is unconfirmed.",
            ),
          );
          try {
            killer.kill();
          } catch {}
        }, 5000);
      } catch (error) {
        fallback(error as Error);
      }
    });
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

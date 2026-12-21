import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { parseLinuxProcessStat, processIdentity } from "./identity.js";

export type ProcessState = "alive" | "exited" | "unknown";

function presence(pid: number): ProcessState {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "exited"
      : "unknown";
  }
}

/** Inspect one process, not its descendants. A null recorded identity cannot
 * prove ownership; omit the identity only when checking PID existence alone.
 */
export async function inspectProcess(
  pid: number | null,
  start?: string | null,
): Promise<ProcessState> {
  if (pid === null) return "exited";
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  if (process.platform === "win32") {
    // Historical processes are usually gone; avoid PowerShell when the PID
    // probe already proves exit. Surviving PIDs still need their identity.
    const state = presence(pid);
    if (state !== "alive" || start === undefined) return state;
  }
  if (process.platform === "linux") {
    try {
      const parsed = parseLinuxProcessStat(
        await readFile(`/proc/${pid}/stat`, "utf8"),
        pid,
      );
      if (parsed?.state === "Z" || parsed?.state === "X") return "exited";
    } catch (error) {
      if (
        ["ENOENT", "ESRCH"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        return "exited";
    }
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await promisify(execFile)(
        "/bin/ps",
        ["-p", String(pid), "-o", "stat="],
        {
          env: { ...process.env, LC_ALL: "C" },
          timeout: 2000,
        },
      );
      if (["Z", "X"].includes(stdout.trim().charAt(0))) return "exited";
    } catch {
      // A failed probe is not proof of exit. Identity/PID checks still apply.
    }
  }
  if (start === undefined) return presence(pid);
  const actual = await processIdentity(pid);
  if (actual !== null && start !== null)
    return actual === start ? "alive" : "exited";
  return presence(pid) === "exited" ? "exited" : "unknown";
}

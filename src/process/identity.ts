import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { windowsProcessIdentity } from "./windows.js";

const execProcess = promisify(execFile);

/** /proc/<pid>/stat's parenthesized comm may contain spaces, ')' and newlines. */
export function parseLinuxProcessStat(text: string, pid: number) {
  if (!text.startsWith(`${pid} (`)) return null;
  const end = text.lastIndexOf(") ");
  if (end < 0) return null;
  const fields = text
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  const state = fields[0],
    group = fields[2],
    session = fields[3],
    start = fields[19];
  if (
    !state ||
    !/^[A-Za-z]$/.test(state) ||
    ![group, session, start].every(
      (value) => value !== undefined && /^\d+$/.test(value),
    )
  )
    return null;
  const processGroup = Number(group),
    sessionId = Number(session);
  if (!Number.isSafeInteger(processGroup) || !Number.isSafeInteger(sessionId))
    return null;
  return { state, processGroup, sessionId, start: start! };
}

/** Creation identity distinguishes a live process from a reused PID. */
export async function processIdentity(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") return await windowsProcessIdentity(pid);
    if (process.platform === "darwin") {
      const { stdout } = await execProcess(
        "/bin/ps",
        ["-p", String(pid), "-o", "lstart="],
        {
          env: { ...process.env, LC_ALL: "C" },
          timeout: 2000,
        },
      );
      return stdout.trim() ? "darwin:" + stdout.trim() : null;
    }
    const stat = await readFile("/proc/" + pid + "/stat", "utf8");
    return parseLinuxProcessStat(stat, pid)?.start ?? null;
  } catch {
    return null;
  }
}

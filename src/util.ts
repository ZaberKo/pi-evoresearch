import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomInt, createHash } from "node:crypto";
import { mkdir, open, rename, readFile } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute, sep, win32 } from "node:path";
export function id(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(
    { length: 12 },
    () => alphabet[randomInt(alphabet.length)],
  ).join("");
}
export const hash = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");
export function fail(message: string, code = "invalid_request"): never {
  throw Object.assign(new Error(message), { code });
}
export function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}
export async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + id() + ".tmp";
  const f = await open(temp, "wx", 0o600);
  try {
    await f.writeFile(text);
    await f.sync();
  } finally {
    await f.close();
  }
  await rename(temp, path);
  // Windows cannot open directories for fsync; the file itself was synced above.
  if (process.platform === "win32") return;
  const dir = await open(dirname(path), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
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
export async function processIdentity(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const { stdout } = await execProcess(
        win32.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks }`,
        ],
        { timeout: 5000, windowsHide: true },
      );
      const ticks = stdout.trim();
      return /^\d+$/.test(ticks) ? "win32:" + ticks : null;
    }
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
/** Node clamps delays above 2^31-1 ms to 1 ms. Keep long deadlines in safe chunks. */
export function scheduleTimeout(
  delayMs: number,
  callback: () => void,
): () => void {
  if (Number.isNaN(delayMs) || delayMs < 0)
    throw new RangeError("Timeout must be nonnegative");
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout>;
  let cancelled = false;
  const arm = () => {
    // Infinity can result from converting a very large, finite seconds budget.
    const remaining = delayMs - (performance.now() - started);
    timer = setTimeout(
      () => {
        if (cancelled) return;
        if (performance.now() - started >= delayMs) callback();
        else arm();
      },
      Math.min(2_147_483_647, Math.max(0, Math.ceil(remaining))),
    );
  };
  arm();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
export function errorCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  )
    return error.code;
  return "internal_error";
}

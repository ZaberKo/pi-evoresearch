import { execFile, spawn } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

function systemExecutable(...parts: string[]): string {
  return win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    ...parts,
  );
}

export async function windowsProcessIdentity(
  pid: number,
): Promise<string | null> {
  const { stdout } = await promisify(execFile)(
    systemExecutable("WindowsPowerShell", "v1.0", "powershell.exe"),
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

/** Matches Pi's Windows cancellation strategy; Job ownership is not required.
 * Failure stays explicit: killing a leader alone does not prove tree cleanup.
 */
export async function terminateWindowsProcessTree(
  pid: number,
  signal: NodeJS.Signals,
): Promise<void> {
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
    const fallback = (error: Error) => {
      if (settled) return;
      try {
        process.kill(pid, signal);
      } catch {}
      complete(
        new Error(
          "taskkill could not run; attempted to stop the leader, but descendant cleanup is unconfirmed: " +
            error.message,
        ),
      );
    };
    try {
      const killer = spawn(
        systemExecutable("taskkill.exe"),
        ["/F", "/T", "/PID", String(pid)],
        {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        },
      );
      killer.stderr?.on("data", (data: Buffer) => {
        stderr = (stderr + data.toString()).slice(-2048);
      });
      killer.once("error", fallback);
      killer.once("close", (code) => {
        if (settled) return;
        if (code === 0) complete();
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
}

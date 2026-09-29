import { mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnRuntimeProcess } from "../process/spawn.js";
import { Store } from "../store/index.js";
import type { SupervisorLaunch } from "./daemon.js";

/** Launch independently from the current Pi. Ownership is claimed atomically
 * by Supervisor.run(), so concurrent starts cannot claim the same Git project.
 */
export async function startSupervisor(
  dbPath: string,
  researchId: string,
  reload = false,
): Promise<void> {
  const store = new Store(dbPath);
  let directory: string;
  try {
    directory = store.getResearch(researchId).directory;
  } finally {
    store.close();
  }
  await mkdir(directory, { recursive: true });
  const logPath = join(directory, "supervisor.log");
  const log = await open(logPath, "a", 0o600);
  try {
    const { child, start } = spawnRuntimeProcess("supervisor", {
      detached: true,
      logFd: log.fd,
      cwd: directory,
    });
    try {
      await new Promise<void>((accept, reject) => {
        const timeout = setTimeout(() => {
          finish(new Error(`Supervisor startup timed out. Inspect ${logPath}`));
        }, 60_000);
        function finish(error?: Error) {
          clearTimeout(timeout);
          child.removeListener("message", onMessage);
          child.removeListener("exit", onExit);
          child.removeListener("error", onError);
          if (error) reject(error);
          else accept();
        }
        function onMessage(message: { type?: string; error?: string }) {
          if (message.type === "supervisor_ready") finish();
          else if (message.type === "bootstrap_error")
            finish(
              new Error(
                message.error ?? `Supervisor failed. Inspect ${logPath}`,
              ),
            );
        }
        const onExit = (code: number | null) =>
          finish(
            new Error(
              `Supervisor exited during startup (${code}). Inspect ${logPath}`,
            ),
          );
        const onError = (error: Error) => finish(error);
        child.on("message", onMessage);
        child.once("exit", onExit);
        child.once("error", onError);
        start({
          dbPath: resolve(dbPath),
          researchId,
          reload,
        } satisfies SupervisorLaunch);
      });
    } catch (error) {
      child.kill("SIGTERM");
      throw error;
    } finally {
      // No writable session, stream or IPC channel ties the daemon to the UI.
      child.on("error", () => {});
      if (child.connected) child.disconnect();
      child.unref();
    }
  } finally {
    await log.close();
  }
}

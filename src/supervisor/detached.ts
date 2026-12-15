import { open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawnRuntimeProcess } from "../process/spawn.js";
import { Store } from "../store/index.js";
import { errorMessage } from "../util.js";
import type { SupervisorLaunch } from "./daemon.js";
import {
  finishUnstartedResearch,
  reconcileStoppedResearch,
} from "./recovery.js";

/** Launch independently from the current Pi. Ownership is claimed atomically
 * by Supervisor.run(), so concurrent starts cannot claim the same Git project.
 */
export async function startSupervisor(
  dbPath: string,
  researchId: string,
  options: Omit<SupervisorLaunch, "dbPath" | "researchId"> = {},
): Promise<void> {
  const store = new Store(dbPath);
  let version: number | undefined;
  let launchEnded = true;
  try {
    const research = store.getResearch(researchId);
    version = research.state_version;
    const directory = research.directory;
    // startResearch reserved this directory. Never recreate it after clean.
    const logPath = join(directory, "supervisor.log");
    const log = await open(logPath, "a", 0o600);
    try {
      const { child, start } = spawnRuntimeProcess("supervisor", {
        detached: true,
        logFd: log.fd,
        cwd: directory,
      });
      launchEnded = false;
      try {
        await new Promise<void>((accept, reject) => {
          function finish(error?: Error) {
            child.removeListener("message", onMessage);
            child.removeListener("exit", onExit);
            child.removeListener("error", onError);
            child.removeListener("disconnect", onDisconnect);
            if (error) reject(error);
            else accept();
          }
          function onMessage(message: { type?: string; error?: string }) {
            if (message.type === "supervisor_ready") finish();
            else if (message.type === "bootstrap_error")
              finish(
                new Error(
                  `Supervisor failed during startup: ${message.error ?? "no error details were reported"}. Inspect ${logPath}`,
                ),
              );
          }
          const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
            finish(
              new Error(
                `Supervisor exited during startup (${signal ? "signal " + signal : "exit code " + code}). Inspect ${logPath}`,
              ),
            );
          const onError = (error: Error) =>
            finish(
              new Error(
                `Cannot launch Supervisor. Inspect ${logPath}. Details: ${error.message}`,
                { cause: error },
              ),
            );
          const onDisconnect = () =>
            finish(
              new Error(
                `Supervisor disconnected before readiness. Inspect ${logPath}`,
              ),
            );
          child.on("message", onMessage);
          child.once("exit", onExit);
          child.once("error", onError);
          child.once("disconnect", onDisconnect);
          start({
            ...options,
            dbPath: resolve(dbPath),
            researchId,
          } satisfies SupervisorLaunch);
        });
      } catch (error) {
        // Confirm this launch exited before repairing its records. Receiving a
        // bootstrap_error alone does not prove all of its code has stopped.
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((accept, reject) => {
            const timeout = setTimeout(() => {
              child.removeListener("exit", exited);
              reject(
                new Error(
                  `Failed Supervisor startup has not confirmed process exit. Inspect ${logPath}. Original failure: ${errorMessage(error)}`,
                  {
                    cause: error,
                  },
                ),
              );
            }, 12_000);
            const force = setTimeout(() => child.kill("SIGKILL"), 5000);
            function exited() {
              clearTimeout(timeout);
              clearTimeout(force);
              accept();
            }
            child.once("exit", exited);
            child.kill("SIGTERM");
          });
        }
        launchEnded = true;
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
  } catch (error) {
    if (launchEnded && version !== undefined)
      finishUnstartedResearch(
        store,
        researchId,
        version,
        error instanceof Error ? error.message : String(error),
      );
    await reconcileStoppedResearch(store, researchId);
    throw error;
  } finally {
    store.close();
  }
}

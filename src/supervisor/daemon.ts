import { Store } from "../store/index.js";
import type { ResolvedConfig } from "../protocol/index.js";
import { Supervisor } from "./main.js";
import { prepareResearchReload } from "./reload.js";
import { finishUnstartedResearch } from "./recovery.js";

export interface SupervisorLaunch {
  dbPath: string;
  researchId: string;
  reloadConfig?: ResolvedConfig;
  projectTrusted?: boolean;
  startupInput?: string;
}

/** The frontend owns only the startup handshake, never this process's lifetime. */
export async function runChild(payload: unknown): Promise<void> {
  const options = payload as SupervisorLaunch;
  if (
    !options ||
    typeof options.dbPath !== "string" ||
    typeof options.researchId !== "string" ||
    (options.startupInput !== undefined &&
      typeof options.startupInput !== "string")
  )
    throw new Error("Invalid Supervisor launch");
  const store = new Store(options.dbPath);
  const version = store.getResearch(options.researchId).state_version;
  const supervisor = new Supervisor(store, options.researchId, {
    projectTrusted: options.projectTrusted,
    prepare: (mutation) => {
      if (options.reloadConfig) {
        prepareResearchReload(store, options.researchId, mutation);
        mutation.research.config = options.reloadConfig;
      }
      if (options.startupInput?.trim())
        mutation.research.startup_input = options.startupInput;
      else delete mutation.research.startup_input;
    },
    onReady() {
      if (process.connected)
        process.send?.({ type: "supervisor_ready" }, () => {
          if (process.connected) process.disconnect?.();
        });
    },
  });
  const shutdown = () => supervisor.stop(5000, "normal_exit");
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  try {
    await supervisor.run();
  } catch (error) {
    // run() has already drained its temporary guard. Persist an unclaimed
    // startup failure even when the launching Pi disconnected before readiness.
    finishUnstartedResearch(
      store,
      options.researchId,
      version,
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  } finally {
    process.removeListener("SIGTERM", shutdown);
    process.removeListener("SIGINT", shutdown);
    store.close();
  }
  // Plugins may leave timers installed. All owned roles and guards have drained.
  process.exit(0);
}

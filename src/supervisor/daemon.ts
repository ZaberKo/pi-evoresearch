import { Store } from "../store/index.js";
import { Supervisor } from "./main.js";
import { prepareResearchReload } from "../client.js";

export interface SupervisorLaunch {
  dbPath: string;
  researchId: string;
  reload: boolean;
}

/** The frontend owns only the startup handshake, never this process's lifetime. */
export async function runChild(payload: unknown): Promise<void> {
  const options = payload as SupervisorLaunch;
  if (
    !options ||
    typeof options.dbPath !== "string" ||
    typeof options.researchId !== "string"
  )
    throw new Error("Invalid Supervisor launch");
  const store = new Store(options.dbPath);
  const supervisor = new Supervisor(store, options.researchId, {
    prepare: options.reload
      ? (mutation) => prepareResearchReload(store, options.researchId, mutation)
      : undefined,
    onReady() {
      if (process.connected)
        process.send?.({ type: "supervisor_ready" }, () => {
          if (process.connected) process.disconnect();
        });
    },
  });
  const shutdown = () => supervisor.stop(5000, "normal_exit");
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  try {
    await supervisor.run();
  } finally {
    process.removeListener("SIGTERM", shutdown);
    process.removeListener("SIGINT", shutdown);
    store.close();
  }
  // Plugins may leave timers installed. All owned roles and guards have drained.
  process.exit(0);
}

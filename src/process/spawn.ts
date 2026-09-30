import {
  fork,
  type ChildProcess,
  type ForkOptions,
  type SpawnOptions,
} from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getHostModules } from "../pi/host-modules.js";

export type RuntimeEntry = "supervisor" | "role";

/** Start Node without inheriting Pi's terminal, debugger or test-runner flags.
 * The caller registers the child PID before allowing it to run a role.
 */
export function spawnRuntimeProcess(
  entry: RuntimeEntry,
  options: { detached?: boolean; logFd?: number; cwd?: string } = {},
): { child: ChildProcess; start(payload: unknown): void } {
  const aliases = { ...getHostModules().aliases };
  for (const name of Object.keys(getHostModules().modules)) {
    if (!aliases[name] || !existsSync(aliases[name]))
      throw new Error(
        `Background research requires an installed Node.js Pi SDK (${name} has no module file). Use the Node.js installation of Pi.`,
      );
  }
  const bootstrap = new URL("../../dist/process/bootstrap.js", import.meta.url);
  if (!existsSync(bootstrap))
    throw new Error(
      "Background runtime is missing. Run pnpm build:runtime first.",
    );
  const forkOptions = {
    detached: options.detached ?? false,
    windowsHide: true,
    cwd: options.cwd,
    execArgv: [],
    stdio: [
      "ignore",
      options.logFd ?? "ignore",
      options.logFd ?? "ignore",
      "ipc",
    ],
    serialization: "json",
  } satisfies ForkOptions & Pick<SpawnOptions, "windowsHide">;
  const child = fork(fileURLToPath(bootstrap), [], forkOptions);
  let started = false;
  return {
    child,
    start(payload) {
      if (started)
        throw new Error("Runtime process has already been initialized");
      started = true;
      child.send({ type: "bootstrap", entry, aliases, payload }, (error) => {
        if (error) child.emit("error", error);
      });
    },
  };
}

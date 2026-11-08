import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import type { RuntimeEntry } from "./spawn.js";
import type { HostModules } from "../pi/host-modules.js";

interface Bootstrap {
  type: "bootstrap";
  entry: RuntimeEntry;
  aliases: Record<string, string>;
  payload: unknown;
}

// No SDK imports here: use the exact installed Pi modules supplied by the host.
// IPC is private to the spawning process, not a public command listener.
const abandoned = () => process.exit(1);
process.once("disconnect", abandoned);
process.once("message", (message: Bootstrap) => {
  void boot(message).catch((error) => {
    const text =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(text + "\n");
    if (process.connected)
      process.send?.({ type: "bootstrap_error", error: text }, () =>
        process.exit(1),
      );
    else process.exit(1);
  });
});

async function boot(message: Bootstrap): Promise<void> {
  if (
    message.type !== "bootstrap" ||
    !["supervisor", "role"].includes(message.entry)
  )
    throw new Error("Invalid background runtime initialization");
  const modules: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(message.aliases))
    modules[name] = await import(pathToFileURL(path).href);
  // Reproduce Pi's extension-facing exports from the installed public modules.
  const compat = modules[
    "@earendil-works/pi-ai/compat"
  ] as typeof import("@earendil-works/pi-ai/compat");
  const { Type } = modules.typebox as typeof import("typebox");
  const extensionAi = {
    ...compat,
    Type,
    StringEnum: (...args: Parameters<typeof compat.StringEnum>) =>
      Type.Unsafe(compat.StringEnum(...args)),
  };
  modules["@earendil-works/pi-ai"] = extensionAi;
  modules["@earendil-works/pi-ai/compat"] = extensionAi;
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    virtualModules: modules,
    alias: message.aliases,
  });
  const { setHostModules } = await loader.import<{
    setHostModules(value: HostModules): void;
  }>(new URL("../pi/host-modules.js", import.meta.url).href);
  setHostModules({ modules, aliases: message.aliases });
  const entry =
    message.entry === "supervisor"
      ? "../supervisor/daemon.js"
      : "../runner/process-entry.js";
  const { runChild } = await loader.import<{
    runChild(payload: unknown): Promise<void>;
  }>(new URL(entry, import.meta.url).href);
  // Entries synchronously install their own disconnect handling. A Supervisor
  // survives frontend exit; a role must stop if its Supervisor disappears.
  process.removeListener("disconnect", abandoned);
  await runChild(message.payload);
}

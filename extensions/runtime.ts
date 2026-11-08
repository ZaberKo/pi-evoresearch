import * as coding from "@earendil-works/pi-coding-agent";
import * as core from "@earendil-works/pi-agent-core";
import * as ai from "@earendil-works/pi-ai/compat";
import * as models from "@earendil-works/pi-ai/models";
import * as oauth from "@earendil-works/pi-ai/oauth";
import * as providers from "@earendil-works/pi-ai/providers/all";
import * as tui from "@earendil-works/pi-tui";
import * as typebox from "typebox";
import * as compile from "typebox/compile";
import * as value from "typebox/value";
import { createJiti } from "jiti";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostModules } from "../src/pi/host-modules.js";

/** Pi resolves these imports to its own modules, including bundled installations.
 * Keep the compiled runtime on this loader so native Node imports cannot silently
 * resolve a second SDK from the extension's dependency tree.
 */
export async function runtimeLoader() {
  const modules: Record<string, unknown> = {
    "@earendil-works/pi-coding-agent": coding,
    "@earendil-works/pi-agent-core": core,
    "@earendil-works/pi-ai": ai,
    "@earendil-works/pi-ai/compat": ai,
    "@earendil-works/pi-ai/models": models,
    "@earendil-works/pi-ai/oauth": oauth,
    "@earendil-works/pi-ai/providers/all": providers,
    "@earendil-works/pi-tui": tui,
    typebox,
    "typebox/compile": compile,
    "typebox/value": value,
  };
  // Node children need file paths from the Pi installation that loaded us.
  // The extension package itself can be installed without any SDK peers.
  const piDirectory = await realpath(coding.getPackageDir());
  const resolve = createJiti(join(piDirectory, "package.json")).esmResolve;
  const aliases: Record<string, string> = {};
  for (const name of Object.keys(modules)) {
    const id = name === "@earendil-works/pi-ai" ? name + "/compat" : name;
    const url = resolve(id, { try: true });
    if (url?.startsWith("file:")) aliases[name] = fileURLToPath(url);
  }
  const loader = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    virtualModules: modules,
    alias: aliases,
  });
  const { setHostModules } = await loader.import<{
    setHostModules(host: HostModules): void;
  }>(new URL("../dist/pi/host-modules.js", import.meta.url).href);
  setHostModules({ modules, aliases });
  return loader;
}

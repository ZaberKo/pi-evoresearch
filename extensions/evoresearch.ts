import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runtimeLoader } from "./runtime.ts";
export default async function (pi: ExtensionAPI): Promise<void> {
  const loader = await runtimeLoader();
  const register = await loader.import<(pi: ExtensionAPI) => void>(
    new URL("../dist/host.js", import.meta.url).href,
    { default: true },
  );
  register(pi);
}

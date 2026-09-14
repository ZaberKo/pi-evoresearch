import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default async function (pi: ExtensionAPI): Promise<void> {
  const entry = new URL("../dist/host.js", import.meta.url).href;
  const { default: register } = await import(entry);
  register(pi);
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBackgroundExtension } from "./extension.js";

export * from "./extension.js";
export * from "./jobs.js";
export * from "./render.js";
export * from "./shell.js";

export default function backgroundBash(pi: ExtensionAPI) {
  return createBackgroundExtension().extension(pi);
}

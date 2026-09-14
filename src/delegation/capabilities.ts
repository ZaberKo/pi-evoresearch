import {
  DefaultPackageManager,
  SettingsManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";

/** Resolve public Pi resource paths without running extension factories during preflight. */
export async function probeChildBridgeDiscovery(
  configRoot: string,
  bridgeEntry: string,
  agentDir = getAgentDir(),
): Promise<{ available: boolean; reason?: string }> {
  try {
    const manager = new DefaultPackageManager({
      cwd: configRoot,
      agentDir,
      settingsManager: SettingsManager.create(configRoot, agentDir),
    });
    const resolved = await manager.resolve();
    const target = realpathSync(bridgeEntry);
    const available = resolved.extensions.some((resource) => {
      if (!resource.enabled) return false;
      try {
        return realpathSync(resource.path) === target;
      } catch {
        return false;
      }
    });
    return available
      ? { available: true }
      : {
          available: false,
          reason:
            "The evoresearch extension is not installed in Pi package/project discovery. A parent-only -e extension is not inherited by pi-subagents. Install the package before using research assistants.",
        };
  } catch (error) {
    return {
      available: false,
      reason:
        "Cannot resolve child extension resources: " +
        (error instanceof Error ? error.message : String(error)),
    };
  }
}

import { delimiter, join } from "node:path";
import {
  getAgentDir,
  type ExtensionContext,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

export type ShellSettings = Pick<
  SettingsManager,
  "getShellPath" | "getShellCommandPrefix"
>;

/** Pi's getShellEnv/resolveSpawnContext are private. Mirror their environment
 * contract for background commands, using the public agent directory API.
 * Capture this at launch; never persist environment values in job records.
 */
export function shellEnvironment(
  ctx: Pick<ExtensionContext, "sessionManager" | "model" | "thinkingLevel">,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const pathKey =
    Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  const entries = currentPath.split(delimiter).filter(Boolean);
  const bin = join(getAgentDir(), "bin");
  env[pathKey] = entries.includes(bin)
    ? currentPath
    : [bin, currentPath].filter(Boolean).join(delimiter);
  for (const key of [
    "PI_SESSION_ID",
    "PI_SESSION_FILE",
    "PI_PROVIDER",
    "PI_MODEL",
    "PI_REASONING_LEVEL",
  ])
    delete env[key];
  env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
  const file = ctx.sessionManager.getSessionFile();
  if (file) env.PI_SESSION_FILE = file;
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  delete env.EVORESEARCH_RUNNER_TOKEN;
  return env;
}

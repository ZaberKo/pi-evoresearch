import { shellEnvironment as sessionEnvironment } from "@zaberchann/pi-background-bash";
export type { ShellSettings } from "@zaberchann/pi-background-bash";
export function shellEnvironment(
  ctx: Parameters<typeof sessionEnvironment>[0],
) {
  const env = sessionEnvironment(ctx);
  delete env.EVORESEARCH_RUNNER_TOKEN;
  return env;
}

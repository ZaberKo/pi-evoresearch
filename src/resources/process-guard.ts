import { ProcessGuard as CommandGuard } from "@zaberchann/pi-background-bash/process";

export {
  GuardedChild,
  type CommandProcess,
  type GuardSpawnOptions,
  type GuardRequest,
  type GuardResponse,
} from "@zaberchann/pi-background-bash/process";

export class ProcessGuard extends CommandGuard {
  constructor(options: ConstructorParameters<typeof CommandGuard>[0] = {}) {
    const env = { ...process.env };
    delete env.EVORESEARCH_RUNNER_TOKEN;
    super({ ...options, env });
  }
}

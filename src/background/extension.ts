import {
  createBackgroundExtension as createJobs,
  type BackgroundOptions,
} from "@zaberko/pi-background-bash";
import {
  evaluationAdapter,
  prepareEnv,
  type EvaluationExecutor,
} from "./jobs.js";
import { renderJob } from "./render.js";

export { backgroundReceipts } from "@zaberko/pi-background-bash";

type Options = Omit<BackgroundOptions, "adapter" | "prepareEnv" | "render">;

export function createBackgroundExtension({
  evaluation,
  ...options
}: Options & { evaluation?: EvaluationExecutor } = {}) {
  const { hasCustomJobs, ...manager } = createJobs({
    ...options,
    prepareEnv,
    adapter: evaluationAdapter(evaluation),
    render: renderJob,
  });
  return { ...manager, hasEvaluation: hasCustomJobs };
}

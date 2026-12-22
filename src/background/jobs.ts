import {
  type JobAdapter,
  type BashInput as Command,
  type JobExecution as Execution,
  type JobRecord as Task,
} from "@zaberchann/pi-background-bash";

export interface BashInput extends Command {
  evaluation?: boolean;
}
export interface JobRecord extends Task {
  formal?: boolean;
  evaluation?: {
    evaluation_id: string;
    run_number: number;
    directory: string;
    code_commit: string;
    output_commit: string | null;
    archive_error: string | null;
  };
}
export interface JobExecution extends Omit<Execution, "allocated"> {
  allocated(
    value: NonNullable<JobRecord["evaluation"]>,
    log: string,
  ): Promise<void>;
}
export type EvaluationExecutor = (
  input: BashInput & { cwd: string },
  execution: JobExecution,
) => Promise<{ exitCode: number | null; timedOut?: boolean }>;

export function evaluationAdapter(evaluation?: EvaluationExecutor): JobAdapter {
  return {
    flag: evaluation
      ? {
          name: "evaluation",
          description:
            'Run a formal experiment on the approved commit. Write outputs to the allocated run directory. Even if the command exits with code 0, wait for the final status. Only "succeeded" confirms that the measurements were accepted.',
        }
      : undefined,
    prepare(input: BashInput) {
      if (!input.evaluation) return;
      if (!evaluation)
        throw new Error(
          "Formal evaluations are only available to the owning Worker.",
        );
      return {
        fields: { formal: true },
        execute: (command, execution) =>
          evaluation(command, {
            ...execution,
            allocated: (details, log) =>
              execution.allocated({ evaluation: details }, log),
          }),
      };
    },
  };
}

export function prepareEnv(env: NodeJS.ProcessEnv) {
  delete env.EVORESEARCH_RUNNER_TOKEN;
}

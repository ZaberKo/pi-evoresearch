import { startsWithRawError } from "../error-text.js";
import { executionTimeoutMessage, finished, type JobRecord } from "./jobs.js";

// Indent multiline values so a command/description remains one labelled field.
const field = (label: string, value: string) =>
  `${label}: ${value.split("\n").join("\n  ")}`;

function summary(job: JobRecord): string[] {
  return [
    `Task: ${job.job_id}`,
    `Status: ${job.status}`,
    ...(job.description ? [field("Description", job.description)] : []),
    field("Working directory", job.cwd),
    field("Log", job.log ?? (job.status === "queued" ? "pending" : "none")),
  ];
}

export function renderJobList(
  jobs: JobRecord[],
  omittedFinished: number,
): string {
  if (!jobs.length) return "No matching background tasks.";
  const active = jobs.filter((job) => !finished(job.status)).length;
  return [
    `Background tasks: ${active} active, ${jobs.length - active} finished shown.`,
    ...jobs.map((job) => summary(job).join("\n")),
    ...(omittedFinished
      ? [
          `${omittedFinished} older finished tasks omitted. Use bash_job get with a known job_id.`,
        ]
      : []),
  ].join("\n\n");
}

function guidance(job: JobRecord): string[] {
  const hints: string[] = [];
  switch (job.status) {
    case "queued":
    case "running":
      if (job.status === "queued" && job.formal && !job.evaluation)
        hints.push(
          "The experiment starts automatically when a slot opens. No need to poll for a log path.",
        );
      hints.push(
        "Wait for the completion notice or use bash_job to check or stop this task.",
      );
      break;
    case "finishing":
      hints.push(
        job.formal && job.exit_code !== undefined
          ? "The command has exited. Experiment outputs are still being checked and saved."
          : "Saving the final task status. Wait for confirmation.",
      );
      break;
    case "stopping":
      hints.push(
        "The task may still be running. Wait for the final status before restarting it.",
      );
      break;
    default:
      return [];
  }
  if (job.formal)
    hints.push(
      "Keep HEAD unchanged. Edits, shell commands, subagents, request_review and complete_worker are blocked until the final status arrives.",
    );
  return hints;
}

// Formal runs report the effective limit, which can be shorter than the
// requested timeout. Preserve any diagnostics following the first line.
function taskError(job: JobRecord): string | undefined {
  if (job.status !== "timed_out" || !job.formal) return job.error;
  return job.error?.replace(
    /^timeout:(\S+)(?=\n|$)/,
    (line, seconds: string) =>
      Number.isFinite(Number(seconds))
        ? executionTimeoutMessage(Number(seconds))
        : line,
  );
}

export function renderJob(job: JobRecord, detailed = false): string {
  const error = taskError(job);
  return [
    ...summary(job),
    ...(detailed
      ? [
          field("Command", job.command),
          `Created: ${job.created_at}`,
          ...(job.finished_at ? [`Finished: ${job.finished_at}`] : []),
          ...(job.timeout !== undefined
            ? [`Requested timeout: ${job.timeout}s`]
            : []),
        ]
      : []),
    ...(job.exit_code !== undefined
      ? [`Exit code: ${job.exit_code ?? "unavailable"}`]
      : []),
    ...(job.stop_reason ? [field("Stop reason", job.stop_reason)] : []),
    ...(job.evaluation
      ? [
          `Experiment: run-${job.evaluation.run_number}`,
          field("Experiment directory", job.evaluation.directory),
          field("Code commit", job.evaluation.code_commit),
          ...(job.evaluation.output_commit
            ? [field("Output commit", job.evaluation.output_commit)]
            : []),
        ]
      : []),
    ...guidance(job),
    ...(error
      ? [startsWithRawError(error) ? `Error:\n${error}` : `Error: ${error}`]
      : []),
  ].join("\n");
}

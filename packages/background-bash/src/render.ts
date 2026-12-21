import { diagnosticField } from "./error-text.js";
import { finished, type JobRecord } from "./jobs.js";

// Indent multiline values so a command/description remains one labelled field.
export const field = (label: string, value: string) =>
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

export function guidance(job: JobRecord): string[] {
  const hints: string[] = [];
  switch (job.status) {
    case "queued":
    case "running":
      hints.push(
        "Wait for the completion notice or use bash_job to check or stop this task.",
      );
      break;
    case "finishing":
      hints.push("Saving the final task status. Wait for confirmation.");
      break;
    case "stopping":
      hints.push(
        "The task may still be running. Wait for the final status before restarting it.",
      );
      break;
    default:
      return [];
  }
  return hints;
}

export function renderJob(
  job: JobRecord,
  detailed = false,
  extra: { fields?: string[]; guidance?: string[] } = {},
): string {
  const error = job.error;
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
    ...(extra.fields ?? []),
    ...(extra.guidance ?? guidance(job)),
    ...(error ? [diagnosticField("Error", error)] : []),
  ].join("\n");
}

import { finished, type JobRecord } from "./jobs.js";

// Indent multiline values so a command/description remains one labelled field.
const field = (label: string, value: string) =>
  `${label}: ${value.split("\n").join("\n  ")}`;

function summary(job: JobRecord): string[] {
  return [
    `Task: ${job.job_id}`,
    `Status: ${job.status}`,
    ...(job.description ? [field("Description", job.description)] : []),
    field("Working directory", job.cwd),
    ...(job.log ? [field("Log", job.log)] : ["Log: not allocated"]),
  ];
}

export function renderJobList(
  jobs: JobRecord[],
  omittedFinished: number,
): string {
  if (!jobs.length) return "No background tasks in this session.";
  const active = jobs.filter((job) => !finished(job.status)).length;
  return [
    `Background tasks: ${active} active, ${jobs.length - active} finished shown.`,
    jobs.map((job) => summary(job).join("\n")).join("\n\n"),
    ...(omittedFinished
      ? [
          `${omittedFinished} older finished tasks omitted. Use get with a known job_id to inspect them.`,
        ]
      : []),
    "Use get for command, timestamps and outcome details. Read or search the log only as needed.",
  ].join("\n\n");
}

export function renderJob(job: JobRecord, detailed = false): string {
  return [
    ...summary(job),
    ...(detailed
      ? [
          field("Command", job.command),
          `Created: ${job.created_at}`,
          ...(job.finished_at ? [`Finished: ${job.finished_at}`] : []),
          ...(job.timeout !== undefined
            ? [`Execution timeout: ${job.timeout} seconds`]
            : []),
        ]
      : []),
    ...(job.exit_code !== undefined
      ? [`Exit code: ${job.exit_code ?? "unavailable"}`]
      : []),
    ...(job.error ? [field("Error", job.error)] : []),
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
    ...(job.status === "stopping"
      ? [
          "Stop requested; exit is not yet confirmed. Do not repeat the command. Completion resumes this session, or use bash_job get to wait for the final status.",
        ]
      : !finished(job.status)
        ? [
            "Task still active; do not repeat the command. Use bash_job get to check or wait, or stop to cancel. Otherwise do other permitted work or end your reply; completion resumes this session.",
          ]
        : []),
    ...(job.formal && !finished(job.status)
      ? [
          "While this experiment is active, use read, grep, find or ls to inspect files and bash_job to check or stop it. write, edit, bash, background_bash, subagent, request_review and complete_worker are unavailable until the experiment finishes, including output saving. Keep HEAD unchanged.",
        ]
      : []),
    job.log
      ? "Command output is not included. Use read with offset/limit, grep, or permitted bash commands to inspect the log as needed."
      : finished(job.status)
        ? "The task ended before a command log was allocated."
        : job.status === "stopping"
          ? "No command log had been allocated when the stop was requested."
          : "No command log has been allocated yet. Queued experiments start automatically when capacity is available; do not poll just to obtain a log path.",
  ].join("\n");
}

import {
  field,
  guidance,
  renderJob as renderTask,
  executionTimeoutMessage,
  finished,
} from "@zaberchann/pi-background-bash";
import type { JobRecord } from "./jobs.js";
export { renderJobList } from "@zaberchann/pi-background-bash";

function experimentGuidance(job: JobRecord) {
  if (!job.formal || finished(job.status)) return;
  const hints =
    job.status === "finishing" && job.exit_code !== undefined
      ? [
          "The command has exited. Experiment outputs are still being checked and saved.",
        ]
      : guidance(job);
  if (job.status === "queued" && !job.evaluation)
    hints.unshift(
      "The experiment starts automatically when a slot opens. No need to poll for a log path.",
    );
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

export function renderJob(
  job: JobRecord,
  detailed = false,
  { receipt = false } = {},
): string {
  return renderTask({ ...job, error: taskError(job) }, detailed, {
    receipt,
    fields: job.evaluation
      ? [
          `Experiment: run-${job.evaluation.run_number}`,
          field("Experiment directory", job.evaluation.directory),
          field("Code commit", job.evaluation.code_commit),
          ...(job.evaluation.output_commit
            ? [field("Output commit", job.evaluation.output_commit)]
            : []),
        ]
      : [],
    guidance: experimentGuidance(job),
  });
}

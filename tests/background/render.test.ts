import { expect, it } from "vitest";
import { renderJob, renderJobList } from "../../src/background/render.js";
import type { JobRecord } from "../../src/background/jobs.js";
const job: JobRecord = {
  job_id: "job_abc",
  session_id: "private-session",
  command: "printf secret-command",
  description: "Run tests | inspect results\nsecond line",
  cwd: "/project",
  log: "/logs/output.log",
  status: "failed",
  exit_code: 1,
  created_at: "2026-09-24T00:00:00Z",
  finished_at: "2026-09-24T00:01:00Z",
  background: true,
  formal: false,
};
it("uses labelled text blocks with log locations and explicitly reports omitted history", () => {
  const text = renderJobList(
    [
      job,
      { ...job, job_id: "job_xyz", status: "running", description: undefined },
    ],
    3,
  );
  expect(text).toContain("1 active, 1 finished shown");
  expect(text).toContain("Task: job_abc\nStatus: failed");
  expect(text).toContain(
    "Description: Run tests | inspect results\n  second line",
  );
  expect(text).toContain("Log: /logs/output.log");
  expect(text).toContain("3 older finished tasks omitted");
  expect(text).not.toContain("secret-command");
  expect(text).not.toContain("private-session");
});
it("only detailed queries show full command and timestamps; optional experiment fields remain explicit", () => {
  const formal = {
    ...job,
    evaluation: {
      evaluation_id: "private-eval",
      run_number: 3,
      directory: "/runs/run-3",
      code_commit: "code-sha",
      output_commit: "output-sha",
      archive_error: null,
    },
  };
  expect(renderJob(formal, true)).toContain("Command: printf secret-command");
  expect(renderJob(formal, true)).toContain("Created: 2026-09-24T00:00:00Z");
  expect(renderJob(formal, true)).toContain("Experiment: run-3");
  expect(renderJob(formal, true)).toContain("Code commit: code-sha");
  expect(renderJob(formal, true)).toContain("Output commit: output-sha");
  expect(renderJob(formal)).not.toContain("secret-command");
  expect(renderJob(formal)).not.toContain("private-eval");
  expect(renderJob(job)).not.toContain("Experiment:");
});
it("does not promise a queued start for a stopping task without a log", () => {
  const text = renderJob({
    ...job,
    status: "stopping",
    log: undefined,
    exit_code: undefined,
    finished_at: undefined,
  });
  expect(text).toContain("Stop requested; exit is not yet confirmed.");
  expect(text).toContain(
    "No command log had been allocated when the stop was requested.",
  );
  expect(text).not.toContain("start automatically");
  expect(text).not.toContain("stop to cancel");
});

it.each(["queued", "running", "finishing", "stopping"] as const)(
  "explains formal experiment restrictions while %s, even before run allocation",
  (status) => {
    const active = { ...job, status, formal: true, evaluation: undefined };
    const text = renderJob(active);
    expect(text).toContain("read, grep, find or ls");
    expect(text).toContain(
      "request_review and complete_worker are unavailable",
    );
    expect(text).toContain("including output saving");
    expect(renderJob({ ...active, formal: false })).not.toContain(
      "are unavailable",
    );
  },
);
it.each([
  "succeeded",
  "failed",
  "stopped",
  "timed_out",
  "interrupted",
] as const)(
  "does not report active experiment restrictions after %s",
  (status) => {
    expect(renderJob({ ...job, status, formal: true })).not.toContain(
      "are unavailable",
    );
  },
);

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
it("lists only public task fields and marks truncated history", () => {
  const queued = {
    ...job,
    job_id: "job_xyz",
    status: "queued" as const,
    description: undefined,
    log: undefined,
  };
  const rows = [
    { job_id: "job_xyz", status: "queued", cwd: "/project", log: null },
    {
      job_id: "job_abc",
      status: "failed",
      description: job.description,
      cwd: "/project",
      log: "/logs/output.log",
    },
  ];
  expect(JSON.parse(renderJobList([queued, job], 0))).toEqual(rows);
  expect(JSON.parse(renderJobList([queued, job], 3))).toEqual([
    ...rows,
    { omitted_finished: 3 },
  ]);
  expect(renderJobList([], 0)).toBe("[]");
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
  const receipt = renderJob(formal, false, { receipt: true });
  expect(receipt).not.toMatch(/Description:|Working directory:/);
  expect(receipt).toContain("Experiment: run-3");
  expect(receipt).toContain("Output commit: output-sha");
  expect(renderJob(formal)).not.toContain("secret-command");
  expect(renderJob(formal)).not.toContain("private-eval");
  expect(renderJob(job)).not.toContain("Experiment:");
});

const active: JobRecord = {
  ...job,
  status: "running",
  exit_code: undefined,
  finished_at: undefined,
};

it("keeps ordinary Pi results self-contained without experiment instructions", () => {
  expect(renderJob(active)).toBe(`Task: job_abc
Status: running
Description: Run tests | inspect results
  second line
Working directory: /project
Log: /logs/output.log
Wait for the completion notice or use bash_job to check or stop this task.`);
  expect(renderJob({ ...active, status: "queued" })).not.toContain(
    "experiment",
  );
  expect(renderJob({ ...active, status: "finishing" })).toContain(
    "Saving the final task status",
  );
});

it("does not promise a queued start or a log after a stop request", () => {
  const text = renderJob({
    ...active,
    status: "stopping",
    formal: true,
    log: undefined,
  });
  expect(text).toContain("Log: none");
  expect(text).toContain("may still be running");
  expect(text).not.toContain("automatically");
  expect(text).not.toContain("check or stop");
});

it("distinguishes queued experiments from output validation and saving", () => {
  const formal = { ...active, formal: true };
  const queued = renderJob({ ...formal, status: "queued", log: undefined });
  expect(queued).toContain("Log: pending");
  expect(queued).toContain("starts automatically");
  const saving = renderJob({ ...formal, status: "finishing", exit_code: 0 });
  expect(saving).toContain("The command has exited.");
  expect(saving).toContain("checked and saved");
  expect(saving).not.toContain("check or stop");
  expect(renderJob({ ...formal, status: "finishing" })).not.toContain(
    "has exited",
  );
});

it("reports the effective experiment timeout without losing cleanup errors", () => {
  const text = renderJob(
    {
      ...job,
      formal: true,
      timeout: 120,
      status: "timed_out",
      error: "timeout:60\nCould not confirm experiment cleanup: unavailable",
    },
    true,
  );
  expect(text).toContain("Requested timeout: 120s");
  expect(text).toContain(
    "Error: Command exceeded the execution timeout (60s).\nCould not confirm experiment cleanup: unavailable",
  );
});

it.each(["queued", "running", "finishing", "stopping"] as const)(
  "shows restrictions only for formal experiments while %s",
  (status) => {
    const text = renderJob({ ...active, status, formal: true });
    expect(text).toContain("Keep HEAD unchanged");
    expect(text).not.toMatch(/\b(grep|find|ls)\b/);
    expect(renderJob({ ...active, status })).not.toContain("HEAD");
  },
);

it.each([
  "succeeded",
  "failed",
  "stopped",
  "timed_out",
  "interrupted",
] as const)("omits generic instructions after %s", (status) => {
  const text = renderJob({
    ...job,
    status,
    formal: true,
    exit_code: status === "succeeded" ? 0 : 1,
  });
  expect(text).toMatch(/Exit code: [01]$/);
});

it("keeps framework text plain and error last, including in detailed queries", () => {
  const formal = {
    ...job,
    formal: true,
    exit_code: 0,
    error:
      'Unexpected changes outside the allocated run directory:\n- "src/model.js"',
    evaluation: {
      evaluation_id: "eval",
      run_number: 3,
      directory: "/run-3",
      code_commit: "sha",
      output_commit: null,
      archive_error: null,
    },
  };
  for (const detailed of [false, true])
    expect(renderJob(formal, detailed)).toMatch(
      /Code commit: sha\nError: Unexpected changes outside the allocated run directory:\n- "src\/model.js"$/,
    );
});

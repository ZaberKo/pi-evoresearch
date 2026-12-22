import { rawError } from "../../src/error-text.js";
import { executionTimeoutMessage, type JobRecord } from "../../src/jobs.js";
import { backgroundCompletion } from "../../src/notification.js";
import { renderJob } from "../../src/render.js";
import { hash } from "../../src/util.js";

const examples = [
  {
    job_id: "job_8wvsmv7n6e9r",
    description: "Run the cache regression tests",
    command: "pnpm test cache",
    status: "succeeded",
    exit_code: 0,
  },
  {
    job_id: "job_6yr5d8g6pr54",
    description: "Run integration tests against the local database",
    command: "pnpm test integration",
    status: "failed",
    exit_code: 1,
  },
  {
    job_id: "job_gbu4pmr2w6pq",
    description: "Benchmark concurrent cache misses",
    command: "pnpm bench",
    status: "timed_out",
    exit_code: null,
    timeout: 60,
    error: executionTimeoutMessage(60),
  },
  {
    job_id: "job_wvj7ejmqb3gp",
    description: "Collect latency traces",
    command: "pnpm trace",
    status: "stopped",
    exit_code: null,
    stop_reason: "Stop requested via bash_job.",
  },
  {
    job_id: "job_yz1f4z5tcvu9",
    description: "Check the release build",
    command: "pnpm build",
    status: "failed",
    error: rawError(new Error("spawn /usr/bin/bash ENOENT")),
  },
] as const;

export function previewNotifications() {
  const session_id = "preview";
  return examples.map((example) => {
    const job = {
      ...example,
      session_id,
      created_at: new Date().toISOString(),
      cwd: "/home/demo/workspace/cache",
      log: `/home/demo/.pi/agent/background-jobs/${hash(session_id)}/${example.job_id}/output.log`,
      background: true,
    } satisfies JobRecord;
    return { job, message: backgroundCompletion(job.job_id, renderJob(job)) };
  });
}

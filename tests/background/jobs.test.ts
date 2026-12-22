import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluationAdapter,
  prepareEnv,
  type EvaluationExecutor,
} from "../../src/background/jobs.js";
import { BackgroundJobs, finished } from "@zaberchann/pi-background-bash";
import { renderJob } from "../../src/background/render.js";

const roots: string[] = [];
const managers: BackgroundJobs[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((jobs) => jobs.close()));
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function setup(evaluation?: EvaluationExecutor, owner = "owner") {
  const root = await mkdtemp(join(tmpdir(), "evo-background-"));
  roots.push(root);
  const jobs = new BackgroundJobs({
    root,
    sessionId: owner,
    adapter: evaluationAdapter(evaluation),
    prepareEnv,
  });
  managers.push(jobs);
  return { root, jobs };
}
const command = (code: string) =>
  "node -e '" + code.replaceAll("'", "'\\''") + "'";

it("labels shell configuration errors but keeps argument validation plain", async () => {
  const { root } = await setup();
  const shell = join(root, "missing-shell");
  const jobs = new BackgroundJobs({
    root,
    sessionId: "custom",
    shellPath: () => shell,
  });
  managers.push(jobs);
  const result = await jobs.start({ command: "echo test", wait: null }, root);
  expect(result.error).toBe(
    `<raw_error>\nCustom shell path not found: ${shell}\n</raw_error>`,
  );
  await expect(jobs.start({ command: "test\0" }, root)).rejects.toThrow(
    /^command and cwd must not contain NUL characters\.$/,
  );
});

it("labels native storage failures even before a task is registered", async () => {
  const { root } = await setup();
  const file = join(root, "file");
  await writeFile(file, "");
  const jobs = new BackgroundJobs({ root: file, sessionId: "other" });
  managers.push(jobs);
  const error =
    /^Cannot load background tasks\.\n<raw_error>\n[^]*\n<\/raw_error>$/;
  await expect(jobs.list()).rejects.toThrow(error);
  await expect(jobs.start({ command: "echo test" }, root)).rejects.toThrow(
    error,
  );
});

it("returns a short command once, with persisted output and no background notification", async () => {
  const { jobs, root } = await setup();
  const result = await jobs.start(
    {
      command: command('console.log("你好");console.error("stderr")'),
      wait: 5,
    },
    root,
  );
  expect(result).toMatchObject({
    status: "succeeded",
    exit_code: 0,
    background: false,
  });
  expect(result).not.toHaveProperty("output");
  expect(result).not.toHaveProperty("truncated");
  expect(await readFile(result.log!, "utf8")).toContain("你好");
  expect(jobs.pending()).toEqual([]);
  expect(await readFile(result.log!, "utf8")).toContain("stderr");
  expect(
    JSON.parse(
      await readFile(join(jobs.directory, result.job_id, "job.json"), "utf8"),
    ),
  ).toMatchObject({ status: "succeeded", exit_code: 0 });
});

it("runs one process across the wait boundary and retains finished output for queries", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    {
      command: command(
        'require("fs").appendFileSync("starts", "one\\n");setTimeout(()=>console.log("done"), 200)',
      ),
      wait: 0,
    },
    root,
  );
  expect(finished(task.status)).toBe(false);
  expect(jobs.activeCount()).toBe(1);
  const result = await jobs.get(task.job_id, 5);
  expect(result.status).toBe("succeeded");
  expect(await readFile(result.log!, "utf8")).toContain("done");
  expect(await readFile(join(root, "starts"), "utf8")).toBe("one\n");
  expect(jobs.pending()).toEqual([task.job_id]);
  expect(await jobs.list()).toEqual([]);
  expect(await jobs.list(true)).toHaveLength(1);
  expect(await jobs.get(task.job_id)).not.toHaveProperty("output");
});

it("execution timeout survives a zero-second wait; quiet commands are not treated as finished", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    { command: command("setTimeout(()=>{}, 10000)"), wait: 0, timeout: 0.15 },
    root,
  );
  const result = await jobs.get(task.job_id, 5);
  expect(result.status).toBe("timed_out");
  expect(result.error).toBe("Command exceeded the execution timeout (0.15s).");
});

it("query cancellation leaves the command running; explicit stop confirms exit", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    { command: command("setTimeout(()=>{}, 10000)"), wait: 0 },
    root,
  );
  const controller = new AbortController();
  const query = jobs.get(task.job_id, 10, controller.signal);
  controller.abort();
  await expect(query).rejects.toBeDefined();
  expect(jobs.activeCount()).toBe(1);
  expect((await jobs.stop(task.job_id)).status).toBe("stopped");
  expect(jobs.activeCount()).toBe(0);
  expect((await jobs.stop(task.job_id)).status).toBe("stopped");
});

it("does not bind a returned background task to the old tool-call abort signal", async () => {
  const { jobs, root } = await setup();
  const controller = new AbortController();
  const task = await jobs.start(
    {
      command: command('setTimeout(()=>console.log("survived"), 100)'),
      wait: 0,
    },
    root,
    controller.signal,
  );
  controller.abort();
  expect(await jobs.get(task.job_id, 5)).toMatchObject({
    status: "succeeded",
  });
});

it("cancels the launched command when its initial tool wait is aborted", async () => {
  const { jobs, root } = await setup();
  const controller = new AbortController();
  const work = jobs.start(
    { command: command("setTimeout(()=>{}, 10000)"), wait: 30 },
    root,
    controller.signal,
  );
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    await expect(work).rejects.toBeDefined();
  } finally {
    clearTimeout(timer);
  }
  expect(jobs.activeCount()).toBe(0);
});

it("closes owned jobs and permits reading their records from a later runtime", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    { command: command("setTimeout(()=>{}, 10000)"), wait: 0 },
    root,
  );
  await jobs.close();
  const reader = new BackgroundJobs({ root, sessionId: "owner" });
  managers.push(reader);
  expect(await reader.get(task.job_id)).toMatchObject({
    status: "stopped",
    stop_reason: "Owning session closed.",
  });
  const other = new BackgroundJobs({ root, sessionId: "another" });
  managers.push(other);
  await expect(other.get(task.job_id)).rejects.toThrow(
    "Unknown task in this session",
  );
});

it("keeps full logs on disk without embedding output in start, get, list or stop", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    {
      command: command('console.log("x".repeat(80000));console.log("tail")'),
      wait: 5,
    },
    root,
  );
  const log = await readFile(task.log!, "utf8");
  expect(log.endsWith("x".repeat(80000) + "\ntail\n")).toBe(true);
  for (const result of [
    task,
    await jobs.get(task.job_id),
    await jobs.stop(task.job_id),
    ...(await jobs.list(true)),
  ]) {
    expect(result).not.toHaveProperty("output");
    expect(result).not.toHaveProperty("truncated");
    expect(result.log).toBe(task.log);
  }
  // Querying status must not depend on the log remaining readable.
  await rm(task.log!);
  expect(await jobs.get(task.job_id)).toMatchObject({
    status: "succeeded",
    log: task.log,
  });
});

it("marks unfinished historical records interrupted without restarting their command", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    { command: command('console.log("finished")'), wait: 5 },
    root,
  );
  await jobs.close();
  const path = join(jobs.directory, task.job_id, "job.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  record.status = "running";
  record.background = true;
  record.command = "this command must never be restarted";
  await writeFile(path, JSON.stringify(record));
  const reader = new BackgroundJobs({ root, sessionId: "owner" });
  managers.push(reader);
  expect(await reader.get(task.job_id)).toMatchObject({
    status: "interrupted",
    error: expect.stringContaining("has not been restarted"),
  });
  expect(reader.activeCount()).toBe(0);
  expect(reader.pending()).toEqual([]);
});

it("keeps formal work pending through finalization even after an exit code exists", async () => {
  let release!: () => void;
  const finishedValidation = new Promise<void>((done) => {
    release = done;
  });
  const { jobs, root } = await setup(async (_input, execution) => {
    await execution.phase("running");
    execution.exited(0);
    await execution.phase("finishing");
    await finishedValidation;
    throw new Error("metrics.json is invalid");
  });
  try {
    const task = await jobs.start(
      { command: "evaluate", evaluation: true, wait: 0 },
      root,
    );
    await vi.waitFor(async () =>
      expect(await jobs.get(task.job_id)).toMatchObject({
        status: "finishing",
        exit_code: 0,
      }),
    );
    expect(jobs.pending()).toEqual([]);
    release();
    const result = await jobs.get(task.job_id, 5);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("metrics.json is invalid");
    expect(result).not.toHaveProperty("output");
  } finally {
    release();
  }
});

it("reports a cancelled queued experiment without promising it will start or produce a log", async () => {
  let entered!: () => void;
  const queued = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { jobs, root } = await setup(async (_input, execution) => {
    execution.signal.throwIfAborted();
    entered();
    await new Promise<void>((_resolve, reject) => {
      execution.signal.addEventListener(
        "abort",
        () => reject(execution.signal.reason),
        { once: true },
      );
    });
    return { exitCode: 0 };
  });
  const task = await jobs.start(
    { command: "evaluate", evaluation: true, wait: 0 },
    root,
  );
  await queued;
  expect(task).toHaveProperty("formal", true);
  expect(task).not.toHaveProperty("evaluation");
  expect(renderJob(task)).toContain(
    "request_review and complete_worker are blocked",
  );
  expect(renderJob(task)).toContain("starts automatically when a slot opens");
  const result = await jobs.stop(task.job_id);
  expect(result.status).toBe("stopped");
  expect(result.log).toBeUndefined();
  const text = renderJob(result);
  expect(text).toContain("Log: none");
  expect(text).not.toContain("Error:");
  expect(text).not.toContain("starts automatically");
  expect(text).not.toContain("completion notice");
});

it("reports a rejected experiment without suggesting a future log or notification", async () => {
  const { jobs, root } = await setup(async () => {
    throw new Error("The worktree has uncommitted implementation changes.");
  });
  const result = await jobs.start(
    { command: "evaluate", evaluation: true, wait: null },
    root,
  );
  expect(result.status).toBe("failed");
  expect(result.log).toBeUndefined();
  const text = renderJob(result);
  expect(text).toContain("uncommitted implementation changes");
  expect(text).toContain("Log: none");
  expect(text).not.toContain("starts automatically");
  expect(text).not.toContain("completion notice");
  expect(jobs.pending()).toEqual([]);
});

it("validates units and unsupported formal evaluations before launching", async () => {
  const { jobs, root } = await setup();
  for (const input of [
    { wait: -1 },
    { wait: Infinity },
    { wait: NaN },
    { timeout: 0 },
    { timeout: Infinity },
  ])
    await expect(
      jobs.start({ command: "echo bad", ...input }, root),
    ).rejects.toThrow();
  await expect(
    jobs.start({ command: "echo bad", evaluation: true }, root),
  ).rejects.toThrow("owning Worker");
  expect(await jobs.list(true)).toEqual([]);
});

it("does not let an interrupted registration prevent new commands", async () => {
  const { jobs, root } = await setup();
  const incomplete = join(jobs.directory, "job_aaaaaaaaaaaa");
  await mkdir(incomplete, { recursive: true });
  await writeFile(join(incomplete, "job.json.partial.tmp"), "incomplete write");
  const result = await jobs.start({ command: "printf ready", wait: 5 }, root);
  expect(result.status).toBe("succeeded");
  expect(await jobs.list(true)).toHaveLength(1);
});

it("waits up to three seconds by default instead of returning after one", async () => {
  const { jobs, root } = await setup();
  const result = await jobs.start(
    { command: command("setTimeout(()=>{}, 1200)") },
    root,
  );
  expect(result.status).toBe("succeeded");
});

it.each([null, 60, 3_000_000_000])(
  "accepts wait=%s and returns as soon as execution finishes",
  async (wait) => {
    const { jobs, root } = await setup();
    const result = await jobs.start(
      { command: command("console.log('done')"), wait },
      root,
    );
    expect(result.status).toBe("succeeded");
  },
);

it("a positive get wait can receive the final result after experiment finalization", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { jobs, root } = await setup(async (_input, execution) => {
    await execution.phase("finishing");
    await gate;
    return { exitCode: 0 };
  });
  try {
    const task = await jobs.start(
      { command: "evaluate", evaluation: true, wait: 0 },
      root,
    );
    expect(finished((await jobs.get(task.job_id)).status)).toBe(false);
    const releaseTimer = setTimeout(release, 30);
    try {
      expect((await jobs.get(task.job_id, 5)).status).toBe("succeeded");
    } finally {
      clearTimeout(releaseTimer);
    }
  } finally {
    release();
  }
});

it("notifies the owner when persisting a background task fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "evo-background-storage-"));
  roots.push(root);
  const onError = vi.fn();
  const util = await import("../../packages/background-bash/dist/util.js");
  const spy = vi
    .spyOn(util, "atomicWrite")
    .mockRejectedValue(new Error("Disk full"));
  const jobs = new BackgroundJobs({ root, sessionId: "owner", onError });
  managers.push(jobs);
  try {
    await expect(
      jobs.start({ command: "echo test", wait: 0 }, root),
    ).rejects.toThrow("Disk full");
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Disk full" }),
    );
  } finally {
    spy.mockRestore();
  }
});

it("separates a guarded spawn error from the task fields", async () => {
  const { jobs, root } = await setup();
  const task = await jobs.start(
    {
      command: "echo should-not-run",
      cwd: "missing-working-directory",
      wait: 5,
    },
    root,
  );
  expect(task.status).toBe("failed");
  expect(renderJob(task)).toMatch(
    /\nError:\n<raw_error>\n[^]*ENOENT[^]*\n<\/raw_error>$/,
  );
});

it("preserves native text verbatim and wraps a forwarded system error only once", async () => {
  const raw = "permission denied: a < b & c\n  hint: inspect the directory";
  const { jobs, root } = await setup(async () => {
    throw Object.assign(new Error(raw), { code: "EACCES" });
  });
  const task = await jobs.start(
    { command: "evaluate", evaluation: true, wait: null },
    root,
  );
  expect(renderJob(task)).toContain(
    "Error:\n<raw_error>\n" + raw + "\n</raw_error>",
  );
  const forwarded = await setup(async () => {
    throw Object.assign(new Error(task.error), { code: "EACCES" });
  });
  const result = await forwarded.jobs.start(
    { command: "evaluate", evaluation: true, wait: null },
    forwarded.root,
  );
  expect(result.error).toBe(task.error);
});

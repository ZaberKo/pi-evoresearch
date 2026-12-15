import { resolve } from "node:path";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fileSystem from "node:fs/promises";
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../../src/store/index.js";
import {
  createEvaluationOperations,
  guardedBashOperations,
} from "../../src/runner/shell.js";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import { BackgroundJobs } from "../../src/background/jobs.js";
import { renderJob } from "../../src/background/render.js";
import { mergeConfig } from "../../src/config/index.js";
import type {
  Research,
  Worker,
  TaskSpec,
  TaskLimits,
  Evaluation,
} from "../../src/protocol/index.js";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function fixture(
  options: {
    replyRegistration?: boolean;
    replyBegin?: boolean;
    replyFinish?: boolean;
    replyCancel?: boolean;
    rejectedMetrics?: string;
    beginErrors?: { message: string; code?: string }[];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "evo-shell-")),
    store = new Store(join(root, "state.db"));
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: 2,
  };
  const task = {
    repo: root,
    primary: [],
    limits,
  } as unknown as TaskSpec;
  const research: Research = {
    baseline: baselineFixture(root),
    research_id: "research",
    directory: root,
    ...researchFixtureDocuments(task),
    config: mergeConfig(),
    status: "running",
    pause_reason: null,
    created_at: 1,
    state_version: 0,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    supervisor_url: null,
    supervisor_instance_id: "instance",
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  };
  store.createResearch(research);
  const worker = {
    worker_id: "worker",
    research_id: "research",
    worktree_path: root,
    experiment_path: resolve(root, "evo-worker"),
    parent_worker_id: null,
    status: "running",
    created_at: 1,
    finished_at: null,
  } as Worker;
  store.mutate("research", "worker_created", (m) =>
    store.saveWorker(m, worker),
  );
  mkdirSync(join(root, "evo-worker"));
  const outputDirectory = join(root, "evo-worker", "run-1");
  const evaluation = {
    evaluation_id: "evaluation",
    run_number: 1,
    worker_id: "worker",
    research_id: "research",
    output_directory: outputDirectory,
    log_path: join(outputDirectory, "execution.log"),

    status: "starting",
    code_commit: "code-commit",
    output_commit: null,
    archive_error: null,
  } as Evaluation;
  const methods: string[] = [],
    args: Record<string, unknown>[] = [];
  const handled = new Set<string>();
  let beginAttempts = 0;
  const timer = setInterval(() => {
    for (const item of store.pending("research", "supervisor")) {
      if (handled.has(item.id)) continue;
      if (item.method === "begin_evaluation" && options.replyBegin === false)
        continue;
      if (item.method === "finish_evaluation" && options.replyFinish === false)
        continue;
      if (
        item.method === "cancel_evaluation_request" &&
        options.replyCancel === false
      )
        continue;
      if (
        item.method === "evaluation_process" &&
        options.replyRegistration === false
      )
        continue;
      handled.add(item.id);
      methods.push(item.method);
      args.push(JSON.parse(item.args));
      if (item.method === "begin_evaluation") {
        const error = options.beginErrors?.[beginAttempts++];
        if (error) {
          store.finish(item.id, null, error.message, error.code);
          continue;
        }
      }
      store.finish(
        item.id,
        item.method === "begin_evaluation"
          ? { result: evaluation }
          : item.method === "finish_evaluation"
            ? {
                result: {
                  ...evaluation,
                  status: options.rejectedMetrics ? "failed" : "succeeded",
                  error: options.rejectedMetrics ?? null,
                  output_commit: "output-commit",
                },
              }
            : {},
      );
    }
  }, 5);
  cleanups.push(() => {
    clearInterval(timer);
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const actor = {
    role: "worker" as const,
    worker_id: "worker",

    token: "token",
  };
  const owner = new AbortController();
  const control = { ownerSignal: owner.signal, killGraceMs: 30 };
  const operations = createEvaluationOperations(
    store,
    "research",
    worker,
    actor,
    {
      ...control,
    },
  );
  const guard = new ProcessGuard();
  cleanups.push(() => guard.close());
  const ordinaryOperations = guardedBashOperations(guard);
  return {
    root,
    store,
    operations,
    ordinaryOperations,
    methods,
    args,
    evaluation,
    worker,
    actor,
    control,
    owner,
  };
}

function backgroundFixture(options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options);
  const jobs = new BackgroundJobs({
    root: join(f.root, "jobs"),
    sessionId: "worker-session",
    evaluation: (input, execution) =>
      createEvaluationOperations(f.store, "research", f.worker, f.actor, {
        ...f.control,
        onPhase: execution.phase,
        onExit: execution.exited,
        onTerminationError: execution.terminationError,
        onEvaluation: (run) =>
          execution.allocated(
            {
              evaluation_id: run.evaluation_id,
              run_number: run.run_number,
              directory: run.output_directory,
              code_commit: run.code_commit,
              output_commit: run.output_commit,
              archive_error: run.archive_error,
            },
            run.log_path,
          ),
      }).exec(input.command, input.cwd, {
        signal: execution.signal,
        timeout: input.timeout,
        env: execution.env,
        onData() {}, // The experiment log retains the full output.
      }),
  });
  return { ...f, jobs };
}

describe("background formal experiments", () => {
  it("does not confirm a stop if cancellation cleanup fails", async () => {
    const { jobs, root, store } = backgroundFixture({
      replyBegin: false,
      replyCancel: false,
    });
    try {
      const task = await jobs.start(
        { command: "echo never", evaluation: true, wait: 0 },
        root,
      );
      const pending = (method: string) =>
        store
          .pending("research", "supervisor")
          .find((r) => r.method === method);
      await vi.waitUntil(() => pending("begin_evaluation"));
      const stopping = jobs.stop(task.job_id);
      const cancel = await vi.waitUntil(() =>
        pending("cancel_evaluation_request"),
      );
      store.finish(cancel.id, null, "Supervisor unavailable", "internal_error");
      const result = await stopping;
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Could not confirm experiment cleanup");
      expect(result.error).toContain("Supervisor unavailable");
    } finally {
      await jobs.close();
    }
  });

  it("keeps an accepted measurement when stop arrives during final validation", async () => {
    const { jobs, root, store, evaluation } = backgroundFixture({
      replyFinish: false,
    });
    try {
      const task = await jobs.start(
        { command: "printf measured", evaluation: true, wait: 0 },
        root,
      );
      const finish = await vi.waitUntil(() =>
        store
          .pending("research", "supervisor")
          .find((r) => r.method === "finish_evaluation"),
      );
      const stopping = jobs.stop(task.job_id);
      await vi.waitFor(async () =>
        expect((await jobs.get(task.job_id)).status).toBe("stopping"),
      );
      store.finish(finish.id, {
        result: { ...evaluation, status: "succeeded", output_commit: "saved" },
      });
      expect(await stopping).toMatchObject({
        status: "succeeded",
        exit_code: 0,
        evaluation: { output_commit: "saved" },
      });
    } finally {
      await jobs.close();
    }
  });

  it("does not finish on exit code zero before SQLite validation; reuses the experiment log", async () => {
    const { jobs, root, store, evaluation } = backgroundFixture({
      replyFinish: false,
    });
    try {
      const task = await jobs.start(
        { command: "printf measured", evaluation: true, wait: 0 },
        root,
      );
      expect(task.status).toBe("queued");
      let finishId = "";
      await vi.waitFor(() => {
        finishId =
          store
            .pending("research", "supervisor")
            .find((r) => r.method === "finish_evaluation")?.id ?? "";
        expect(finishId).not.toBe("");
      });
      expect(await jobs.get(task.job_id)).toMatchObject({
        status: "finishing",
        exit_code: 0,
        log: evaluation.log_path,
      });
      expect(jobs.pending()).toEqual([]);
      expect(existsSync(join(jobs.directory, task.job_id, "output.log"))).toBe(
        false,
      );
      store.finish(finishId, {
        result: {
          ...evaluation,
          status: "failed",
          error: "Invalid metrics",
          output_commit: null,
        },
      });
      const result = await jobs.get(task.job_id, 5);
      expect(result).toMatchObject({
        status: "failed",
        exit_code: 0,
        evaluation: {
          code_commit: "code-commit",
          output_commit: null,
          archive_error: null,
        },
      });
      expect(result.error).toContain("Invalid metrics");
      expect(readFileSync(evaluation.log_path, "utf8")).toContain("measured");
    } finally {
      await jobs.close();
    }
  });

  it("cancels queued work before allocating an experiment directory", async () => {
    const { jobs, root, store, methods, evaluation } = backgroundFixture({
      replyBegin: false,
    });
    try {
      const task = await jobs.start(
        { command: "printf should-not-run", evaluation: true, wait: 0 },
        root,
      );
      await vi.waitFor(() =>
        expect(
          store
            .pending("research", "supervisor")
            .some((r) => r.method === "begin_evaluation"),
        ).toBe(true),
      );
      const result = await jobs.stop(task.job_id);
      expect(result.status).toBe("stopped");
      expect(result.evaluation).toBeUndefined();
      expect(methods).toContain("cancel_evaluation_request");
      expect(existsSync(evaluation.output_directory)).toBe(false);
    } finally {
      await jobs.close();
    }
  });

  it("records execution timeout before returning a final background result", async () => {
    const { jobs, root, methods, args } = backgroundFixture();
    try {
      const task = await jobs.start(
        { command: "sleep 10", evaluation: true, wait: 0, timeout: 0.1 },
        root,
      );
      const result = await jobs.get(task.job_id, 5);
      expect(result.status).toBe("timed_out");
      expect(renderJob(result)).toContain(
        "Error: Command exceeded the execution timeout (0.1s).",
      );
      expect(methods).toContain("finish_evaluation");
      expect(args[methods.indexOf("finish_evaluation")]!.error).toBe(
        "timeout:0.1",
      );
    } finally {
      await jobs.close();
    }
  });
});
describe("formal-experiment executor", () => {
  it("runs the formal experiment from the current worktree directory after checking it exists", async () => {
    const { root, operations, methods } = fixture();
    const build = join(root, "build");
    await expect(
      operations.exec("printf completed", build, { onData() {} }),
    ).rejects.toThrow(
      /inside this Worker's worktree[^]*\n<raw_error>\nENOENT[^]*\n<\/raw_error>$/,
    );
    expect(methods).toEqual([]);
    await fileSystem.writeFile(build, "not a directory");
    await expect(
      operations.exec("printf completed", build, { onData() {} }),
    ).rejects.toThrow(/\nThe path is not a directory$/);
    expect(methods).toEqual([]);
    await fileSystem.unlink(build);
    await fileSystem.mkdir(build);
    await operations.exec("printf completed > check-cwd", build, {
      onData() {},
    });
    expect(await fileSystem.readFile(join(build, "check-cwd"), "utf8")).toBe(
      "completed",
    );
    expect(methods).toEqual([
      "begin_evaluation",
      "evaluation_process",
      "finish_evaluation",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a formal working directory that leaves the Worker worktree",
    async () => {
      const { root, operations, methods } = fixture();
      await fileSystem.symlink(join(root, ".."), join(root, "outside"), "dir");
      await expect(
        operations.exec("printf never", join(root, "outside"), { onData() {} }),
      ).rejects.toThrow("Symlink escapes workspace");
      await expect(
        operations.exec("printf never", join(root, ".."), { onData() {} }),
      ).rejects.toThrow("Path escapes workspace");
      expect(methods).toEqual([]);
    },
  );

  it("waits on one admission without starting the execution timeout or shell", async () => {
    const { root, operations, store, evaluation, methods } = fixture({
      replyBegin: false,
    });
    const onData = vi.fn();
    const result = operations.exec("printf finished", root, {
      timeout: 0.15,
      onData,
    });
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")).toHaveLength(1),
    );
    const begin = store.pending("research", "supervisor")[0]!;
    // The execution timeout must not run while waiting for admission.
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(
      store.pending("research", "supervisor").map((row) => row.id),
    ).toEqual([begin.id]);
    expect(existsSync(evaluation.output_directory)).toBe(false);
    expect(onData).not.toHaveBeenCalled();
    store.finish(begin.id, { result: evaluation });
    await expect(result).resolves.toEqual({ exitCode: 0 });
    expect(methods).toEqual(["evaluation_process", "finish_evaluation"]);
    expect(
      store.db
        .prepare(
          "SELECT COUNT(*) AS n FROM rpc_calls WHERE method='begin_evaluation'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it("does not retry an ordinary error merely because its message contains capacity", async () => {
    const { root, operations, methods } = fixture({
      beginErrors: [{ message: "Unexpected filesystem capacity failure" }],
    });
    await expect(
      operations.exec("printf never", root, { onData() {} }),
    ).rejects.toThrow("filesystem capacity");
    expect(methods).toEqual(["begin_evaluation", "cancel_evaluation_request"]);
  });

  it("preserves an admission error when the owner cancels its cleanup wait", async () => {
    const { root, operations, store, owner } = fixture({
      beginErrors: [
        { message: "Worker launch nonce is stale", code: "forbidden" },
      ],
      replyCancel: false,
    });
    const outcome = operations
      .exec("touch must-not-start", root, { onData() {} })
      .catch((error) => error);
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")[0]?.method).toBe(
        "cancel_evaluation_request",
      ),
    );
    owner.abort();
    const failure = await outcome;
    expect(failure).toMatchObject({
      code: "forbidden",
      cause: { code: "forbidden", message: "Worker launch nonce is stale" },
      cleanup_error: { code: "request_cancelled" },
    });
    expect(failure.message).toMatch(/^Worker launch nonce is stale\n/);
    expect(failure.message).toContain("Could not confirm experiment cleanup");
    expect(existsSync(join(root, "must-not-start"))).toBe(false);
    const rows = store.db
      .prepare("SELECT id,method,args FROM rpc_calls ORDER BY rowid")
      .all() as { id: string; method: string; args: string }[];
    expect(rows.map((row) => row.method)).toEqual([
      "begin_evaluation",
      "cancel_evaluation_request",
    ]);
    expect(JSON.parse(rows[1]!.args).begin_request_id).toBe(rows[0]!.id);
    expect(
      store.pending("research", "supervisor").map((row) => row.id),
    ).toEqual([rows[1]!.id]);
  });

  it("preserves a shell timeout while keeping its unconfirmed failure report durable", async () => {
    const { root, operations, store, owner } = fixture({ replyFinish: false });
    const outcome = operations
      .exec("sleep 10", root, { timeout: 0.05, onData() {} })
      .catch((error) => error);
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")[0]?.method).toBe(
        "finish_evaluation",
      ),
    );
    owner.abort();
    const failure = await outcome;
    expect(failure).toMatchObject({
      code: "SHELL_TIMEOUT",
      cause: { code: "SHELL_TIMEOUT", message: "timeout:0.05" },
      cleanup_error: { code: "request_cancelled" },
    });
    expect(failure.message).toMatch(/^timeout:0\.05\n/);
    const pending = store.pending("research", "supervisor");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.method).toBe("finish_evaluation");
    expect(JSON.parse(pending[0]!.args)).toMatchObject({
      exit_code: null,
      error: "timeout:0.05",
    });
  });

  it("waits for delayed successful completion without submitting a second outcome", async () => {
    const { root, operations, store, evaluation } = fixture({
      replyFinish: false,
    });
    let settled = false;
    const outcome = operations
      .exec("printf measured", root, { env: { LC_ALL: "C" }, onData() {} })
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")[0]?.method).toBe(
        "finish_evaluation",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(settled).toBe(false);
    const rows = store.db
      .prepare("SELECT id,args FROM rpc_calls WHERE method='finish_evaluation'")
      .all() as { id: string; args: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.args)).toMatchObject({
      exit_code: 0,
      error: null,
    });
    expect(readFileSync(evaluation.log_path, "utf8")).toBe("measured");
    store.finish(rows[0]!.id, {
      result: { ...evaluation, status: "succeeded" },
    });
    await expect(outcome).resolves.toEqual({ exitCode: 0 });
    expect(
      store.db
        .prepare(
          "SELECT count(*) AS n FROM rpc_calls WHERE method='finish_evaluation'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it("allocates the next recorded run without warning about directories removed by rollback", async () => {
    const { root, operations, store, evaluation } = fixture();
    evaluation.run_number = 3;
    evaluation.output_directory = join(root, "evo-worker", "run-3");
    evaluation.log_path = join(evaluation.output_directory, "execution.log");
    for (const number of [1, 2])
      store.mutate("research", "prior_run", (m) => {
        store.saveEvaluation(m, {
          ...evaluation,
          evaluation_id: "prior-" + number,
          run_number: number,
          output_directory: join(root, "evo-worker", "run-" + number),
          status: "failed",
        });
      });
    await fileSystem.mkdir(join(root, "evo-worker", "run-2"));
    let text = "";
    await expect(
      operations.exec(
        "test -d evo-worker/run-3 && test -f evo-worker/run-3/execution.log && printf measured",
        root,
        {
          onData: (chunk) => {
            text += chunk;
          },
        },
      ),
    ).resolves.toEqual({ exitCode: 0 });
    expect(text).not.toContain("[warning]");
    expect(text).toContain("measured");
    const log = readFileSync(evaluation.log_path, "utf8");
    expect(log).not.toContain("[warning]");
    expect(log).toContain("measured");
    expect(text).toContain(log);
    expect(existsSync(join(root, "evo-worker", "run-1"))).toBe(false);
    expect(existsSync(join(root, "evo-worker", "run-2"))).toBe(true);
  });

  it("preserves an occupied target directory and explains how to retry", async () => {
    const { root, operations, evaluation, methods } = fixture();
    await fileSystem.mkdir(evaluation.output_directory);
    const evidence = join(evaluation.output_directory, "metrics.json");
    await fileSystem.writeFile(evidence, "original evidence");
    await expect(
      operations.exec(
        "printf overwritten > evo-worker/run-1/metrics.json",
        root,
        { onData() {} },
      ),
    ).rejects.toThrow("existing run files were not overwritten");
    expect(readFileSync(evidence, "utf8")).toBe("original evidence");
    expect(methods).not.toContain("evaluation_process");
  });

  it("never classifies ordinary commands by their text", async () => {
    const { root, ordinaryOperations, methods, evaluation } = fixture();
    for (const command of [
      "printf experiment",
      "# evoresearch: full\nprintf experiment",
    ]) {
      let text = "";
      await ordinaryOperations.exec(command, root, {
        env: { LC_ALL: "C" },
        onData: (chunk) => {
          text += chunk;
        },
      });
      expect(text).toBe("experiment");
    }
    expect(methods).toEqual([]);
    expect(existsSync(evaluation.output_directory)).toBe(false);
  });

  it("only declared background experiments register evidence; ordinary tasks stay ordinary", async () => {
    vi.stubEnv("LC_ALL", "C");
    const { jobs, root, methods, args, evaluation } = backgroundFixture();
    const formalCommand =
      'sleep 0.05; printf "%s" "${EVORESEARCH_OUTPUT_DIR-unset}"; test -d ' +
      JSON.stringify(evaluation.output_directory);
    try {
      const [formal, ordinary] = await Promise.all([
        jobs.start(
          { command: formalCommand, evaluation: true, wait: null },
          root,
        ),
        jobs.start(
          { command: 'sleep 0.1; printf "%s" ordinary', wait: null },
          root,
        ),
      ]);
      expect(formal.status).toBe("succeeded");
      expect(readFileSync(formal.log!, "utf8")).toBe("unset");
      expect(ordinary.status).toBe("succeeded");
      expect(ordinary.evaluation).toBeUndefined();
      expect(readFileSync(ordinary.log!, "utf8")).toBe("ordinary");
      expect(methods).toEqual([
        "begin_evaluation",
        "evaluation_process",
        "finish_evaluation",
      ]);
      expect(args[0]).toMatchObject({ command: formalCommand });
    } finally {
      await jobs.close();
    }
  });

  it("records and executes prefixed experiments with the supplied session environment", async () => {
    vi.stubEnv("LC_ALL", "C");
    vi.stubEnv("PI_MODEL", "stale-host-model");
    const { jobs, root, args } = backgroundFixture();
    const command =
      'export EVO_SHELL_TEST=ready\nprintf \'%s|%s|%s\' "$EVO_SHELL_TEST" "$PI_SESSION_ID" "${PI_MODEL-unset}"';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_SESSION_ID: "worker-session",
    };
    delete env.PI_MODEL;
    try {
      const result = await jobs.start(
        { command, evaluation: true, wait: null },
        root,
        undefined,
        env,
      );
      expect(result.status).toBe("succeeded");
      expect(args[0]).toMatchObject({ command });
      expect(readFileSync(result.log!, "utf8")).toBe(
        "ready|worker-session|unset",
      );
    } finally {
      await jobs.close();
    }
  });

  it.each([
    { command: "exit 0", expected: "succeeded" },
    { command: "exit 3", expected: "failed" },
    { command: "sleep 30", timeout: 0.15, expected: "timed_out" },
    { command: "exit 0", failSync: true, expected: "failed" },
    { command: "sleep 30", timeout: 0.15, failSync: true, expected: "failed" },
  ])(
    "preserves $expected if stop arrives during ordinary log sync ($command)",
    async ({ command, timeout, failSync, expected }) => {
      const { root } = fixture();
      const jobs = new BackgroundJobs({ root, sessionId: "ordinary" });
      const native =
        await vi.importActual<typeof fileSystem>("node:fs/promises");
      let taskId: string;
      let stop: ReturnType<typeof jobs.stop> | undefined;
      const intercept = vi
        .spyOn(fileSystem, "open")
        .mockImplementation(async (...args) => {
          const file = await native.open(...args);
          if (String(args[0]).endsWith("output.log")) {
            const sync = file.sync.bind(file);
            vi.spyOn(file, "sync").mockImplementation(async () => {
              stop = jobs.stop(taskId);
              await sync();
              if (failSync) throw new Error("Disk unavailable");
            });
          }
          return file;
        });
      try {
        taskId = (await jobs.start({ command, timeout, wait: 0 }, root)).job_id;
        const final = await jobs.get(taskId, 10);
        expect(final.status).toBe(expected);
        expect(await stop).toMatchObject({
          status: expected,
          stop_reason: expect.any(String),
        });
        if (failSync) expect(final.error).toContain("Disk unavailable");
        if (failSync && timeout)
          expect(final.error).toMatch(
            /exceeded the execution timeout[^]*Cannot save command log/,
          );
      } finally {
        intercept.mockRestore();
        await jobs.close();
      }
    },
  );

  it("keeps a completed experiment when a stop arrives before logging finishes", async () => {
    const f = fixture();
    const controller = new AbortController();
    const operations = createEvaluationOperations(
      f.store,
      "research",
      f.worker,
      f.actor,
      {
        ...f.control,
        onPhase: (phase) => {
          if (phase === "finishing") controller.abort();
        },
      },
    );
    const result = await operations.exec("printf evidence", f.root, {
      signal: controller.signal,
      onData() {},
    });
    expect(controller.signal.aborted).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(f.methods).toEqual([
      "begin_evaluation",
      "evaluation_process",
      "finish_evaluation",
    ]);
  });

  it("closes the execution log even when fsync fails", async () => {
    const { root, operations, evaluation } = fixture();
    const { open: original } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let opened: Awaited<ReturnType<typeof fileSystem.open>> | undefined;
    let close: ReturnType<typeof vi.spyOn> | undefined;
    const intercept = vi
      .spyOn(fileSystem, "open")
      .mockImplementation(async (...args) => {
        const file = await original(...args);
        if (args[0] === evaluation.log_path) {
          opened = file;
          close = vi.spyOn(file, "close");
          vi.spyOn(file, "sync").mockRejectedValue(
            new Error("Execution log fsync failed"),
          );
        }
        return file;
      });
    try {
      await expect(
        operations.exec("printf evidence", root, {
          env: { LC_ALL: "C" },
          onData() {},
        }),
      ).rejects.toThrow("Execution log fsync failed");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      intercept.mockRestore();
      vi.restoreAllMocks();
      await opened?.close();
    }
  });

  it("runs a short full command only after registration, captures logs and consumes no LLM slot", async () => {
    const { root, store, operations, methods, evaluation } = fixture();
    let text = "";
    const result = await operations.exec("printf result", root, {
      env: { LC_ALL: "C" },
      onData: (chunk) => (text += chunk),
    });
    expect(result.exitCode).toBe(0);
    expect(text).toContain("result");
    expect(readFileSync(evaluation.log_path, "utf8")).toBe("result");
    expect(methods).toEqual([
      "begin_evaluation",
      "evaluation_process",
      "finish_evaluation",
    ]);
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM llm_requests").get(),
    ).toEqual({ n: 0 });
  });
  it("reports rejected metrics after OS success without submitting a second completion", async () => {
    const { root, operations, store } = fixture({
      rejectedMetrics: "metrics.json is missing",
    });
    let text = "";
    await expect(
      operations.exec("printf finished", root, {
        env: { LC_ALL: "C" },
        onData: (chunk) => (text += chunk),
      }),
    ).rejects.toThrow(/^metrics\.json is missing$/);
    expect(text).toContain("metrics.json is missing");
    const rows = store.db
      .prepare("SELECT args FROM rpc_calls WHERE method='finish_evaluation'")
      .all() as { args: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.args).exit_code).toBe(0);
  });
  it("records nonzero exits and preserves shell stderr", async () => {
    const { root, operations, args } = fixture();
    let text = "";
    const result = await operations.exec("printf failed >&2; exit 7", root, {
      env: { LC_ALL: "C" },
      onData: (chunk) => (text += chunk),
    });
    expect(result.exitCode).toBe(7);
    expect(text).toContain("failed");
    expect(args.at(-1)).toMatchObject({
      exit_code: 7,
      error: "Shell exited unsuccessfully",
    });
  });
  it("never launches an already cancelled ordinary command", async () => {
    const { root, ordinaryOperations: operations } = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(
      operations.exec("touch must-not-exist", root, {
        signal: controller.signal,
        onData() {},
      }),
    ).rejects.toThrow("aborted");
    expect(existsSync(join(root, "must-not-exist"))).toBe(false);
  });
  it("cancels a running experiment and persists its unfinished completion report", async () => {
    const { root, operations, store } = fixture();
    const controller = new AbortController();
    const promise = operations.exec("sleep 10", root, {
      signal: controller.signal,
      onData() {},
    });
    setTimeout(() => controller.abort(), 170);
    await expect(promise).rejects.toThrow("aborted");
    expect(
      store.db
        .prepare("SELECT args FROM rpc_calls WHERE method='finish_evaluation'")
        .all().length,
    ).toBeGreaterThan(0);
  });
  it("does not execute the experiment when Supervisor registration is unavailable", async () => {
    const { root, operations, store } = fixture({ replyRegistration: false });
    const controller = new AbortController();
    const outcome = operations.exec("touch forbidden-start", root, {
      signal: controller.signal,
      onData() {},
    });
    const assertion = expect(outcome).rejects.toThrow("aborted");
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")[0]?.method).toBe(
        "evaluation_process",
      ),
    );
    controller.abort();
    await assertion;
    expect(existsSync(join(root, "forbidden-start"))).toBe(false);
    const rows = store.db
      .prepare("SELECT args FROM rpc_calls WHERE method='finish_evaluation'")
      .all() as { args: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.args).proof).toEqual({
      never_started: true,
    });
  });
  it("persists cancellation against a begin request whose acceptance is still unknown", async () => {
    const { root, operations, store } = fixture({ replyBegin: false });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await expect(
      operations.exec("printf never", root, {
        signal: controller.signal,
        onData() {},
      }),
    ).rejects.toThrow("aborted");
    const rows = store.db
      .prepare("SELECT method,args FROM rpc_calls ORDER BY created_at")
      .all() as { method: string; args: string }[];
    expect(rows.map((row) => row.method)).toEqual([
      "begin_evaluation",
      "cancel_evaluation_request",
    ]);
    expect(JSON.parse(rows[1]!.args).begin_request_id).toBeTruthy();
  });
  it("records admission cancellation even when the owning Agent has already stopped", async () => {
    const { root, operations, store, owner } = fixture({ replyBegin: false });
    const outcome = operations.exec("printf never", root, {
      signal: owner.signal,
      onData() {},
    });
    const assertion = expect(outcome).rejects.toThrow("aborted");
    await vi.waitFor(() =>
      expect(store.pending("research", "supervisor")[0]?.method).toBe(
        "begin_evaluation",
      ),
    );
    owner.abort();
    await assertion;
    expect(
      store.pending("research", "supervisor").map((row) => row.method),
    ).toContain("cancel_evaluation_request");
  });
  it("bounds a long ordinary shell call without allocating experiment or LLM resources", async () => {
    const { root, ordinaryOperations: operations, methods, store } = fixture();
    await expect(
      operations.exec("sleep 10", root, { timeout: 0.05, onData() {} }),
    ).rejects.toThrow("timeout:0.05");
    expect(methods).toEqual([]);
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM llm_requests").get(),
    ).toEqual({ n: 0 });
  });

  it.each([
    { taskTimeout: 2, callTimeout: 0.05, expected: 0.05 },
    { taskTimeout: 0.05, callTimeout: 2, expected: 0.05 },
    { taskTimeout: null, callTimeout: 0.05, expected: 0.05 },
    { taskTimeout: 0.05, callTimeout: undefined, expected: 0.05 },
  ])(
    "uses the tighter formal execution timeout: task=$taskTimeout, call=$callTimeout",
    async ({ taskTimeout, callTimeout, expected }) => {
      const { root, operations, store } = fixture();
      store.mutate("research", "test_timeout", (m) => {
        m.research.limits.evaluation_timeout_seconds = taskTimeout;
      });
      await expect(
        operations.exec("sleep 10", root, {
          timeout: callTimeout,
          onData() {},
        }),
      ).rejects.toThrow("timeout:" + expected);
    },
  );

  it("waits for redirected background work before reporting a full experiment complete", async () => {
    const { root, operations } = fixture();
    await operations.exec(
      "(sleep 0.2; printf done > background-done) >/dev/null 2>&1 &",
      root,
      { onData() {} },
    );
    expect(existsSync(join(root, "background-done"))).toBe(true);
  });
  it("kills TERM-resistant descendants even when the shell leader closes first", async () => {
    const { root, ordinaryOperations: operations } = fixture();
    let descendant = 0;
    cleanups.push(() => {
      if (descendant) {
        try {
          process.kill(descendant, "SIGKILL");
        } catch {}
      }
    });
    await expect(
      operations.exec(
        "(trap '' TERM; printf ready > background-ready; while :; do sleep 1; done) >/dev/null 2>&1 & echo $! > background-pid; sleep 10",
        root,
        { timeout: 0.2, onData() {} },
      ),
    ).rejects.toThrow("timeout:0.2");
    descendant = Number(readFileSync(join(root, "background-pid"), "utf8"));
    expect(existsSync(join(root, "background-ready"))).toBe(true);
    let state = "exited";
    try {
      const stat = readFileSync("/proc/" + descendant + "/stat", "utf8");
      state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!;
    } catch {}
    expect(["exited", "Z", "X"]).toContain(state);
  });
});

it.each([
  {
    command: "exit 7",
    timeout: undefined,
    original: "Shell exited unsuccessfully",
  },
  { command: "sleep 10", timeout: 0.05, original: "timeout:0.05" },
])(
  "surfaces outside-run modifications after $original",
  async ({ command, timeout, original }) => {
    const reported = [
      original,
      "Unexpected changes outside the allocated run directory:\n- src/model.js\n- unexpected.txt",
      "No files were committed automatically. All changes remain in place. This run is permanently excluded from aggregation.",
    ].join("\n\n");
    const { operations, root } = fixture({ rejectedMetrics: reported });
    await expect(
      operations.exec(command, root, { timeout, onData() {} }),
    ).rejects.toThrow(reported);
  },
);

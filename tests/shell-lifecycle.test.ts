import { resolve } from "node:path";
import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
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
import { Store } from "../src/store/index.js";
import { researchBash, researchBashOperations } from "../src/runner/shell.js";
import { mergeConfig } from "../src/config/index.js";
import type {
  Research,
  Worker,
  TaskSpec,
  TaskLimits,
  Evaluation,
} from "../src/protocol/index.js";
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
function fixture(
  options: {
    replyRegistration?: boolean;
    replyBegin?: boolean;
    rejectedMetrics?: string;
    beginErrors?: { message: string; code?: string }[];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "evo-shell-")),
    store = new Store(join(root, "state.db"));
  const limits: TaskLimits = {
    max_workers: null,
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
    api_address: null,
    instance_id: "instance",
    process_id: null,
    process_start_identity: null,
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
  const control = { controlTimeoutMs: 200, killGraceMs: 30 };
  const operations = researchBashOperations(store, "research", worker, actor, {
    ...control,
    evaluation: true,
  });
  const ordinaryOperations = researchBashOperations(
    store,
    "research",
    worker,
    actor,
    control,
  );
  const bash = researchBash(store, "research", worker, actor, control);
  return {
    root,
    store,
    operations,
    ordinaryOperations,
    bash,
    methods,
    args,
    evaluation,
  };
}
describe("ordinary bash with durable full-experiment registration", () => {
  it("runs the formal experiment from the current worktree directory after checking it exists", async () => {
    const { root, operations, methods } = fixture();
    const build = join(root, "build");
    await expect(
      operations.exec("printf completed", build, { onData() {} }),
    ).rejects.toThrow("inside this Worker's worktree");
    expect(methods).toEqual([]);
    await fileSystem.writeFile(build, "not a directory");
    await expect(
      operations.exec("printf completed", build, { onData() {} }),
    ).rejects.toThrow("not a directory");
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

  it("waits on one admission beyond control and execution timeouts without starting the shell", async () => {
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
    // The fixture's control timeout is 200ms; neither it nor timeout:0.15
    // may expire while waiting for admission.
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
          "SELECT COUNT(*) AS n FROM mailbox WHERE method='begin_evaluation'",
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
    expect(methods).toEqual(["begin_evaluation"]);
  });

  it("warns about missing and extra directories but starts the SQLite-assigned run in a precreated directory", async () => {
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
    await fileSystem.mkdir(join(root, "evo-worker", "run-99"));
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
    expect(text).toContain("[warning]");
    expect(text).toContain("missing: run-1; unexpected: run-99");
    expect(text).toContain("this execution uses run-3");
    expect(text).toContain("measured");
    const log = readFileSync(evaluation.log_path, "utf8");
    expect(log).toContain("[warning]");
    expect(log).toContain("measured");
    expect(text).toContain(log);
    expect(text).toContain("the next formal call allocates run-4");
    expect(existsSync(join(root, "evo-worker", "run-1"))).toBe(false);
    expect(existsSync(join(root, "evo-worker", "run-99"))).toBe(true);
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
    ).rejects.toThrow("existing evidence was not overwritten");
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

  it("keeps the evaluation declaration local to each native bash tool invocation", async () => {
    vi.stubEnv("LC_ALL", "C");
    const { bash, methods, args, evaluation } = fixture();
    // The run directory reaches the evaluator only through the Worker's own
    // command line; the runtime injects no output-directory variable.
    const formalCommand =
      'sleep 0.05; printf "%s" "${EVORESEARCH_OUTPUT_DIR-unset}"; test -d ' +
      JSON.stringify(evaluation.output_directory);
    const [formal, ordinary] = await Promise.all([
      bash.execute(
        "formal",
        { command: formalCommand, evaluation: true },
        undefined,
        undefined,
        undefined!,
      ),
      bash.execute(
        "ordinary",
        { command: 'sleep 0.1; printf "%s" ordinary' },
        undefined,
        undefined,
        undefined!,
      ),
    ]);
    expect(formal.content).toEqual([
      { type: "text", text: expect.stringContaining("unset") },
    ]);
    expect(JSON.stringify(formal.content)).toContain(
      "the next formal call allocates run-2",
    );
    expect(ordinary.content).toEqual([{ type: "text", text: "ordinary" }]);
    expect(methods).toEqual([
      "begin_evaluation",
      "evaluation_process",
      "finish_evaluation",
    ]);
    expect(args[0]).toMatchObject({ command: formalCommand });
    const explicitOrdinary = await bash.execute(
      "explicit-false",
      {
        command: "printf experiment",
        evaluation: false,
      },
      undefined,
      undefined,
      undefined!,
    );
    expect(explicitOrdinary.content).toEqual([
      { type: "text", text: "experiment" },
    ]);
    expect(methods).toHaveLength(3);
  });

  it("closes the execution log even when fsync fails", async () => {
    const { root, operations, evaluation } = fixture();
    const original = fileSystem.open;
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
    expect(text).toContain("the next formal call allocates run-2");
    expect(readFileSync(evaluation.log_path, "utf8")).toBe("result");
    expect(methods).toEqual([
      "begin_evaluation",
      "evaluation_process",
      "finish_evaluation",
    ]);
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM requests").get(),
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
    ).rejects.toThrow("code 0, but the framework rejected");
    expect(text).toContain("metrics.json is missing");
    const rows = store.db
      .prepare("SELECT args FROM mailbox WHERE method='finish_evaluation'")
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
        .prepare("SELECT args FROM mailbox WHERE method='finish_evaluation'")
        .all().length,
    ).toBeGreaterThan(0);
  });
  it("does not execute the experiment when Supervisor registration is unavailable", async () => {
    const { root, operations, store } = fixture({ replyRegistration: false });
    await expect(
      operations.exec("touch forbidden-start", root, {
        onData() {},
      }),
    ).rejects.toThrow();
    expect(existsSync(join(root, "forbidden-start"))).toBe(false);
    const rows = store.db
      .prepare("SELECT args FROM mailbox WHERE method='finish_evaluation'")
      .all() as { args: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.args).proof).toEqual({ never_started: true });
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
      .prepare("SELECT method,args FROM mailbox ORDER BY created_at")
      .all() as { method: string; args: string }[];
    expect(rows.map((row) => row.method)).toEqual([
      "begin_evaluation",
      "cancel_evaluation_request",
    ]);
    expect(JSON.parse(rows[1]!.args).begin_request_id).toBeTruthy();
  });
  it("bounds a long ordinary shell call without allocating experiment or LLM resources", async () => {
    const { root, ordinaryOperations: operations, methods, store } = fixture();
    await expect(
      operations.exec("sleep 10", root, { timeout: 0.05, onData() {} }),
    ).rejects.toThrow("timeout:0.05");
    expect(methods).toEqual([]);
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM requests").get(),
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

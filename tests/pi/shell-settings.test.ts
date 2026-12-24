import { afterEach, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
  createBashToolDefinition,
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { shellEnvironment } from "../../src/pi/shell.js";
import { managedBashTool } from "../../src/runner/shell.js";
import { ProcessGuard } from "../../src/resources/process-guard.js";
import { createBackgroundExtension } from "../../src/background/extension.js";
import type {
  JobRecord,
  EvaluationExecutor,
} from "../../src/background/jobs.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
async function context() {
  vi.stubEnv("LC_ALL", "C");
  const cwd = await mkdtemp(join(tmpdir(), "evo-shell-settings-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  return {
    cwd,
    sessionManager: {
      getSessionId: () => "actual-session",
      getSessionFile: () => join(cwd, "session.jsonl"),
      getBranch: () => [],
    },
    model: { provider: "actual-provider", id: "actual-model" },
    thinkingLevel: "high",
    isIdle: () => false,
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    tools: [],
    executeTool: vi
      .fn()
      .mockRejectedValue(new Error("Unexpected nested tool call")),
  } as unknown as ExtensionToolContext;
}

it.each([true, false])(
  "matches the native Bash environment (model/session file present: %s)",
  async (present) => {
    const ctx = await context();
    vi.stubEnv("PI_MODEL", "stale-model");
    vi.stubEnv("PI_SESSION_FILE", "/stale/session.jsonl");
    vi.stubEnv("PI_REASONING_LEVEL", "stale-thinking");
    if (!present) {
      ctx.model = undefined;
      ctx.thinkingLevel = undefined;
      ctx.sessionManager.getSessionFile = () => undefined;
    }
    let native: NodeJS.ProcessEnv | undefined;
    const bash = createBashToolDefinition(ctx.cwd, {
      operations: {
        async exec(_command, _cwd, { env }) {
          native = env;
          return { exitCode: 0 };
        },
      },
    });
    await bash.execute(
      "native",
      { command: "unused" },
      undefined,
      undefined,
      ctx,
    );
    expect(shellEnvironment(ctx)).toEqual(native);
    const environment = shellEnvironment(ctx);
    const path = Object.keys(environment).find(
      (key) => key.toLowerCase() === "path",
    )!;
    expect(environment[path]!.split(delimiter)).toContain(
      join(getAgentDir(), "bin"),
    );
  },
);

it("managed Bash applies the current prefix once and preserves native session metadata", async () => {
  const ctx = await context();
  const guard = new ProcessGuard();
  cleanups.push(() => guard.close());
  let prefix = "export EVO_SHELL_TEST=first\nprintf 'prefix|'";
  const tool = managedBashTool(ctx.cwd, guard, () => ({
    getShellPath: () => undefined,
    getShellCommandPrefix: () => prefix,
  }));
  const command = 'printf \'%s|%s\' "$EVO_SHELL_TEST" "$PI_SESSION_ID"';
  for (const value of ["first", "second"]) {
    prefix = `export EVO_SHELL_TEST=${value}\nprintf 'prefix|'`;
    const result = await tool.execute(
      "managed",
      { command },
      undefined,
      undefined,
      ctx,
    );
    expect(result.content).toEqual([
      { type: "text", text: `prefix|${value}|actual-session` },
    ]);
  }
});

async function background(
  ctx: ExtensionContext,
  prefix?: string,
  evaluation?: EvaluationExecutor,
) {
  const registered = new Map<string, ToolDefinition>();
  const settings = SettingsManager.inMemory({ shellCommandPrefix: prefix });
  const extension = createBackgroundExtension({
    root: join(ctx.cwd, "jobs"),
    ...(prefix === undefined ? {} : { settings: () => settings }),
    evaluation,
  });
  cleanups.push(() => extension.close());
  await extension.extension({
    on() {},
    getSettings() {
      return SettingsManager.create(ctx.cwd, getAgentDir(), {
        projectTrusted: ctx.isProjectTrusted(),
      }).getSettings();
    },
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  return registered.get("background_bash")!;
}

it("directs active shell jobs to bash_job and limits the advice to end the turn", async () => {
  const tool = await background(await context());
  expect(tool.description).toContain("Use bash_job with the job_id");
  expect(tool.description).not.toContain("pi-subagents");
  expect(tool.description).toContain(
    "While the task is active, you can end your turn",
  );
});

it("background commands execute the prefix and session environment without archiving environment values", async () => {
  const ctx = await context();
  const pathKey =
    Object.keys(process.env).find((key) => key.toLowerCase() === "path") ??
    "PATH";
  vi.stubEnv(pathKey, `${process.env[pathKey] ?? ""}${delimiter}`);
  vi.stubEnv("PI_MODEL", "stale-model");
  vi.stubEnv("EVORESEARCH_RUNNER_TOKEN", "private-token");
  const prefix = "export EVO_SHELL_TEST=ready\nprintf 'prefix|'";
  const tool = await background(ctx, prefix);
  const command =
    'printf \'%s|%s|%s|%s\' "$EVO_SHELL_TEST" "$PI_SESSION_ID" "$PI_MODEL" "${EVORESEARCH_RUNNER_TOKEN-unset}"';
  const result = await tool.execute(
    "background",
    { command, description: "Inspect shell settings", wait: null },
    undefined,
    undefined,
    ctx,
  );
  const job = (result.details as { job: JobRecord }).job;
  expect(job.status).toBe("succeeded");
  expect(job.command).toBe(`${prefix}\n${command}`);
  expect(result.content).toEqual([
    {
      type: "text",
      text: `Task: ${job.job_id}\nStatus: succeeded\nLog: ${job.log}\nExit code: 0`,
    },
  ]);
  expect(await readFile(job.log!, "utf8")).toBe(
    "prefix|ready|actual-session|actual-model|unset",
  );
  const saved = await readFile(join(dirname(job.log!), "job.json"), "utf8");
  expect(saved).not.toContain("private-token");
  expect(JSON.parse(saved)).not.toHaveProperty("env");
  await expect(
    tool.execute(
      "empty",
      { command: " ", wait: null },
      undefined,
      undefined,
      ctx,
    ),
  ).rejects.toThrow("command must not be empty");
});

it("ordinary Pi background tasks load trusted project shell settings over user defaults", async () => {
  const ctx = await context();
  const agentDir = join(ctx.cwd, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  await mkdir(agentDir);
  await mkdir(join(ctx.cwd, ".pi"));
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ shellCommandPrefix: "export EVO_SHELL_TEST=user" }),
  );
  await writeFile(
    join(ctx.cwd, ".pi/settings.json"),
    JSON.stringify({ shellCommandPrefix: "export EVO_SHELL_TEST=project" }),
  );
  const tool = await background(ctx);
  const result = await tool.execute(
    "project",
    { command: "printf '%s' \"$EVO_SHELL_TEST\"", wait: null },
    undefined,
    undefined,
    ctx,
  );
  const job = (result.details as { job: JobRecord }).job;
  expect(await readFile(job.log!, "utf8")).toBe("project");
});

it("formal background execution receives the full prefixed command and owning session environment", async () => {
  const ctx = await context();
  vi.stubEnv("PI_SESSION_ID", "host-session");
  const prefix = "export EVO_SHELL_TEST=formal";
  const evaluation: EvaluationExecutor = vi.fn(async (input, execution) => {
    expect(input.command).toBe(`${prefix}\nevaluate`);
    expect(execution.env.PI_SESSION_ID).toBe("actual-session");
    expect(execution.env.PI_MODEL).toBe("actual-model");
    return { exitCode: 0 };
  });
  const tool = await background(ctx, prefix, evaluation);
  const result = await tool.execute(
    "formal",
    { command: "evaluate", evaluation: true, wait: null },
    undefined,
    undefined,
    ctx,
  );
  expect((result.details as { job: JobRecord }).job.command).toBe(
    `${prefix}\nevaluate`,
  );
  expect(evaluation).toHaveBeenCalledOnce();
});

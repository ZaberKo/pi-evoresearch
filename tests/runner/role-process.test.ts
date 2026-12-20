import { runtimeFixture } from "../support/runtime.js";
import {
  readRoleRuntime,
  writeRoleRuntime,
} from "../../src/supervisor/role-runtime.js";
import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  RemoteSession,
  type RemoteSessionSnapshot,
  type RoleProcessRequest,
} from "../../src/runner/process-session.js";
import { launchRoleProcess } from "../../src/runner/process.js";
import { processIdentity } from "../../src/process/identity.js";
import { Store } from "../../src/store/index.js";

const display = {
  model: "fixture/test",
  model_name: "Test",
  thinking_level: "off",
  context_usage: null,
  response_speed: null,
} as const;
const snapshot: RemoteSessionSnapshot = {
  entries: [],
  cwd: "/fixture",
  path: "/fixture/session.jsonl",
  system_prompt: "system",
  display,
  compacting: false,
  commands: [{ name: "compact" }],
  pending_tool_calls: [],
};
function fixture() {
  const sent: RoleProcessRequest[] = [];
  const child = {
    connected: true,
    send: vi.fn((message: RoleProcessRequest) => {
      sent.push(message);
      return true;
    }),
  };
  const remote = new RemoteSession(
    "role-nonce",
    child as unknown as ChildProcess,
  );
  remote.receive({ type: "session_ready" });
  remote.receive({ type: "session_status", display, compacting: false });
  return { remote, child, sent };
}
const event = { type: "agent_start" } as AgentSessionEvent;

it("resets from an atomic role snapshot and then resumes ordered deltas without duplicates", async () => {
  const f = fixture();
  f.remote.receive({ type: "session_event", sequence: 1, event });
  const first = f.remote.read();
  const request = f.sent[0]!;
  expect(request.type).toBe("session_snapshot");
  if (request.type !== "session_snapshot") throw new Error("Wrong request");
  f.remote.receive({
    type: "session_snapshot",
    id: request.id,
    sequence: 1,
    snapshot,
  });
  f.remote.receive({ type: "session_event", sequence: 2, event });
  expect(await first).toMatchObject({
    live: true,
    sequence: 1,
    reset: snapshot,
    events: [],
  });
  expect(await f.remote.read(1, "role-nonce")).toMatchObject({
    sequence: 2,
    events: [{ sequence: 2, event }],
  });
  expect(await f.remote.read(2, "role-nonce")).toMatchObject({
    sequence: 2,
    events: [],
  });
  f.remote.close();
});

it("bounded stream gaps request a fresh snapshot instead of replaying incomplete history", async () => {
  const f = fixture();
  for (let sequence = 1; sequence <= 600; sequence++)
    f.remote.receive({ type: "session_event", sequence, event });
  const result = f.remote.read(1, "role-nonce");
  const request = f.sent.at(-1)!;
  if (request.type !== "session_snapshot") throw new Error("Wrong request");
  f.remote.receive({
    type: "session_snapshot",
    id: request.id,
    sequence: 600,
    snapshot,
  });
  expect(await result).toMatchObject({
    sequence: 600,
    reset: snapshot,
    events: [],
  });
  f.remote.close();
});

it("reloads both context and full history after an in-place reset without changing the role epoch", async () => {
  const f = fixture();
  f.remote.receive({ type: "session_event", sequence: 1, event });
  f.remote.receive({ type: "session_reset", sequence: 2 });
  const update = f.remote.read(1, "role-nonce");
  const request = f.sent.at(-1)!;
  if (request.type !== "session_snapshot") throw new Error("Wrong request");
  f.remote.receive({
    type: "session_snapshot",
    id: request.id,
    sequence: 2,
    snapshot,
  });
  expect(await update).toMatchObject({
    live: true,
    epoch: "role-nonce",
    sequence: 2,
    reset: snapshot,
    events: [],
  });
  f.remote.receive({ type: "session_event", sequence: 3, event });
  expect(await f.remote.read(2, "role-nonce")).toMatchObject({
    sequence: 3,
    events: [{ sequence: 3, event }],
  });
  f.remote.close();
});

it("closing a role rejects in-flight snapshot requests and reports no live session", async () => {
  const f = fixture();
  const read = f.remote.read();
  const rejected = expect(read).rejects.toThrow("closed");
  f.remote.close();
  await rejected;
  expect(await f.remote.read()).toMatchObject({ live: false, events: [] });
  expect(f.remote.status()).toBeNull();
});

it("reports a missing worktree without crashing the Supervisor or stranding cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "evo-role-spawn-"));
  const registered = vi.fn();
  const cleanupStarted = vi.fn();
  try {
    await expect(
      launchRoleProcess(
        {
          role: "worker",
          researchId: "abcdefghijkl",
          workerId: "wwwwwwwwwwww",
          dbPath: join(directory, "state.sqlite"),
          token: "fixture",
          nonce: "spawn-failure",
        },
        {
          directory,
          cwd: join(directory, "missing"),
          signal: new AbortController().signal,
          submit: async () => {},
          registered,
          cleanupStarted,
        },
      ),
    ).rejects.toThrow(/ENOENT/);
    expect(registered).not.toHaveBeenCalled();
    expect(cleanupStarted).toHaveBeenCalledOnce();
    await expect(cleanupStarted.mock.calls[0]![0]).resolves.toMatchObject({
      cleanup: { status: "confirmed" },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  "normal",
  "exit-write-failure",
  "abort-exit-write-failure",
  "guard-write-failure",
])(
  "isolates role startup failures and exit persistence errors (%s)",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "evo-role-process-"));
    const controllers: AbortController[] = [];
    const dbPath = join(directory, "agent", "evoresearch", "state.sqlite");
    const store = new Store(dbPath);
    store.close();
    const identities: { pid: number; identity: string }[] = [];
    const launched: Awaited<ReturnType<typeof launchRoleProcess>>[] = [];
    try {
      for (const role of ["researcher", "worker", "reviewer"] as const) {
        const controller = new AbortController();
        controllers.push(controller);
        launched.push(
          await launchRoleProcess(
            {
              role,
              researchId: "missing-research",
              dbPath,
              token: "fixture-capability",
              nonce: role + "-nonce",
              workerId: role === "researcher" ? undefined : "worker-id",
              reviewRequestId: role === "reviewer" ? "review-id" : undefined,
            },
            {
              submit: async () => {},
              directory,
              signal: controller.signal,
              registered(pid, identity) {
                identities.push({ pid, identity });
              },
              guardRegistered() {
                if (mode === "guard-write-failure")
                  throw new Error("guard write refused");
              },
              exited() {
                if (mode === "abort-exit-write-failure") controller.abort();
                if (mode.includes("exit-write-failure"))
                  throw new Error("exit write refused");
              },
            },
          ),
        );
      }
      expect(identities).toHaveLength(3);
      expect(new Set(identities.map(({ pid }) => pid)).size).toBe(3);
      expect(identities.every(({ pid }) => pid !== process.pid)).toBe(true);
      const settled = await Promise.allSettled(
        launched.map(({ done }) => done),
      );
      for (const result of settled) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          if (mode === "normal" || mode === "exit-write-failure")
            expect(String(result.reason)).toContain("Unknown research");
          if (mode === "guard-write-failure")
            expect(String(result.reason)).toContain(
              "Failed to handle Agent role_ready: guard write refused",
            );
          if (mode.includes("exit-write-failure"))
            expect(String(result.reason)).toContain(
              "Failed to record Agent process exit: exit write refused",
            );
        }
      }
      for (const role of launched)
        expect(await role.cleanup).toMatchObject({
          cleanup: { status: "confirmed" },
          receipt: {
            path: expect.stringContaining("state.sqlite.guard-"),
            temporary: true,
          },
        });
      for (const { pid } of identities)
        expect(await processIdentity(pid)).toBeNull();
      const files = (await readdir(join(directory, "logs"))).filter((file) =>
        file.endsWith(".log"),
      );
      expect(files).toHaveLength(3);
      if (mode === "normal" || mode === "exit-write-failure")
        for (const file of files)
          expect(
            await readFile(join(directory, "logs", file), "utf8"),
          ).toContain("Unknown research");
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(launched.map(({ done }) => done));
      await rm(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

it("runs a real headless Researcher and dispatches persisted user commands through native Pi", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { git } = await import("../../src/git.js");
  const { Supervisor } = await import("../../src/supervisor/main.js");
  const { mergeConfig } = await import("../../src/config/index.js");
  const { researchFixtureDocuments } =
    await import("../../src/dev/fixture-spec.js");
  const { baselineFixture } = await import("../support/baseline.js");
  const { subagentsPackagePath } =
    await import("../support/research-session.js");
  const root = await mkdtemp(join(tmpdir(), "evo-headless-researcher-"));
  const agentDir = join(root, "agent");
  const directory = join(root, ".evoresearch", "researcher-process");
  await mkdir(directory, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await git(root, ["init", "--quiet"]);
  const commandOutput = join(root, "native-command.txt");
  const commandRelease = join(root, "native-command-release.txt");
  const plugin = join(root, "fake-provider.ts");
  await writeFile(
    plugin,
    `
    import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
    import { writeFile, access } from 'node:fs/promises';
    export default function(pi) {
      const provider = fauxProvider({provider:'fixture',models:[{id:'test',contextWindow:32768,maxTokens:4096}],tokensPerSecond:Infinity});
      provider.setResponses([fauxAssistantMessage('Ready'), fauxAssistantMessage('Handled human input')]);
      pi.registerProvider(provider.provider);
      console.warn('role-log:load');
      pi.on('session_start', async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        console.log('role-log:start');
        process.stderr.write('role-log:stderr\\n');
      });
      pi.on('before_agent_start', () => console.info('role-log:turn'));
      pi.on('session_shutdown', () => console.error('role-log:shutdown'));
      pi.on('session_start',()=>writeFile(${JSON.stringify(join(root, "role-cwd.txt"))},process.cwd()));
      pi.registerCommand('probe',{description:'Write test argument',handler:async args=>{
        await writeFile(${JSON.stringify(commandOutput)},args);
        while (!await access(${JSON.stringify(commandRelease)}).then(()=>true,()=>false))
          await new Promise(resolve=>setTimeout(resolve,10));
      }});
    }
  `,
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [subagentsPackagePath], extensions: [plugin] }),
  );
  const store = new Store(join(agentDir, "evoresearch", "state.sqlite"));
  const limits = {
    max_concurrent_workers: 1,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const researchId = "researcher-process";
  store.createResearch({
    research_id: researchId,
    directory,
    ...researchFixtureDocuments({
      repo: root,
      path: join(root, "research.md"),
      limits,
    }),
    baseline: baselineFixture(root),
    config: mergeConfig({
      dashboard: { port: 0 },
      roles: { researcher: { model: "fixture/test", thinkingLevel: "off" } },
    }),
    status: "running",
    pause_reason: null,
    created_at: Date.now(),
    state_version: 0,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    researcher_status: "starting",
    limits,
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  });
  const supervisor = new Supervisor(store, researchId);
  const running = supervisor.run();
  void running.catch(() => {});
  try {
    await vi.waitFor(
      async () => {
        expect(store.getResearch(researchId).last_error).toBeNull();
        const state = await supervisor.getRemoteSession()?.read();
        expect(JSON.stringify(state?.reset?.entries)).toContain("Ready");
        expect(store.getResearch(researchId).researcher_status).toBe("idle");
      },
      { timeout: 20_000, interval: 100 },
    );
    const remote = supervisor.getRemoteSession()!;
    expect(await readFile(join(root, "role-cwd.txt"), "utf8")).toBe(directory);
    const initial = await remote.read();
    expect(initial.reset?.commands.map(({ name }) => name)).toContain("probe");
    const runtime = readRoleRuntime(store, researchId, "researcher");
    expect(runtime?.pid).not.toBe(process.pid);
    supervisor.service.message(
      "/probe accepted",
      "queue",
      "native-command-request",
    );
    // The same HTTP request ID is deduplicated before it enters the inbox.
    supervisor.service.message(
      "/probe accepted",
      "queue",
      "native-command-request",
    );
    await vi.waitFor(
      async () =>
        expect(await readFile(commandOutput, "utf8")).toBe("accepted"),
      { timeout: 10_000 },
    );
    await vi.waitFor(
      () => {
        expect(store.getResearch(researchId).researcher_status).toBe("running");
      },
      { timeout: 10_000 },
    );
    await writeFile(commandRelease, "continue");
    await vi.waitFor(
      () => {
        expect(store.getResearch(researchId).researcher_status).toBe("idle");
      },
      { timeout: 10_000 },
    );
    supervisor.service.pause();
    expect(() =>
      supervisor.service.message(
        "Blocked while paused",
        "queue",
        "paused-input",
      ),
    ).toThrow("/evoresearch resume");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const paused = await remote.read();
    expect(JSON.stringify(paused.reset?.entries)).not.toContain(
      "Handled human input",
    );
    expect(
      store
        .messages(researchId)
        .filter(
          (message) => message.kind === "pause" || message.kind === "resume",
        ),
    ).toEqual([]);
    supervisor.service.resume("resume-native-input");
    supervisor.service.message("Continue", "queue", "native-user-request");
    await vi.waitFor(
      async () => {
        expect(store.getResearch(researchId).last_error).toBeNull();
        const state = await remote.read();
        expect(JSON.stringify(state.reset?.entries)).toContain(
          "Handled human input",
        );
        expect(JSON.stringify(state.reset?.entries)).not.toContain(
          "Handled pause notification",
        );
        expect(store.getResearch(researchId).researcher_status).toBe("idle");
        expect(
          state.reset?.entries.filter(
            (entry) =>
              entry.type === "custom" &&
              entry.customType === "evoresearch.input_delivery",
          ),
        ).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(
      store.messages(researchId).filter((message) => message.kind === "user"),
    ).toHaveLength(2);
    supervisor.stop(5_000, "user_stop");
    await running;
    expect(store.getResearch(researchId).researcher_status).toBe("stopped");
    const files = (await readdir(join(directory, "logs"))).filter((file) =>
      file.endsWith(".log"),
    );
    expect(files).toHaveLength(1);
    const log = await readFile(join(directory, "logs", files[0]!), "utf8");
    for (const phase of ["load", "start", "stderr", "turn", "shutdown"])
      expect(log).toContain("role-log:" + phase);
    const ref = store.getResearch(researchId).researcher_session!;
    const transcript = await readFile(ref.file_path, "utf8");
    expect(transcript).not.toContain("role-log:");
    expect(transcript).not.toContain("evoresearch.diagnostic");
  } finally {
    await writeFile(commandRelease, "continue");
    supervisor.stop(5_000, "user_stop");
    await running;
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it.each([
  { closed: false, guard: false },
  { closed: true, guard: false },
  { closed: false, guard: true },
  { closed: true, guard: true },
])(
  "waits for orphan roles and guards before a project claim ($closed, $guard)",
  async ({ closed, guard }) => {
    const { spawn } = await import("node:child_process");
    const { git } = await import("../../src/git.js");
    const { mergeConfig } = await import("../../src/config/index.js");
    const { researchFixtureDocuments } =
      await import("../../src/dev/fixture-spec.js");
    const { baselineFixture } = await import("../support/baseline.js");
    const { projectClaim, projectIdentity } =
      await import("../../src/supervisor/project.js");
    const { waitForRoleProcesses } =
      await import("../../src/supervisor/processes.js");
    const { supervisorRunKey } =
      await import("../../src/supervisor/run-record.js");
    const root = await mkdtemp(join(tmpdir(), "evo-orphan-role-"));
    await git(root, ["init", "--quiet"]);
    const store = new Store(join(root, "state.sqlite"));
    const limits = {
      max_concurrent_workers: 1,
      max_proposals: null,
      max_walltime: null,
      max_parallel_evaluations: null,
      evaluation_timeout_seconds: null,
    };
    for (const researchId of ["previous", "next"])
      store.createResearch({
        research_id: researchId,
        directory: join(root, ".evoresearch", researchId),
        ...researchFixtureDocuments({
          repo: root,
          path: join(root, "research.md"),
          limits,
        }),
        baseline: baselineFixture(root),
        config: mergeConfig({ dashboard: { port: 0 } }),
        status: "running",
        pause_reason: null,
        created_at: Date.now(),
        state_version: 0,
        worker_launches: 0,
        researcher_refresh_count: 0,
        researcher_session: null,
        researcher_status: "starting",
        limits,
        supervisor_url: null,
        supervisor_instance_id: researchId === "previous" ? "dead-owner" : null,
        supervisor_pid: researchId === "previous" && !closed ? 999999999 : null,
        supervisor_start_identity:
          researchId === "previous" && !closed ? "dead" : null,
        last_error: null,
      });
    await mkdir(join(root, ".evoresearch", "next"), { recursive: true });
    store.saveSupervisorRun(supervisorRunKey("previous", "dead-owner"), {
      started_at: null,
      ...(closed
        ? {
            exit: {
              reason: "user_stop",
              recorded_at: Date.now(),
            },
          }
        : {}),
    });
    const projectKey = "project_owner:" + (await projectIdentity(root));
    store.setMetadata(projectKey, "previous");
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    try {
      const identity = await processIdentity(child.pid!);
      expect(identity).not.toBeNull();
      writeRoleRuntime(store, "previous", "researcher", {
        ...runtimeFixture("researcher"),
        ...(guard
          ? {
              pid: 999999998,
              start_identity: "gone",
              guard_pid: child.pid,
              guard_start_identity: identity,
            }
          : { pid: child.pid!, start_identity: identity }),
        done: true,
      });
      await expect(waitForRoleProcesses(store, "previous", 10)).rejects.toThrow(
        "Previous Agent process exit could not be confirmed",
      );
      let claimReady = false;
      const preparing = projectClaim(store, "next").then((claim) => {
        claimReady = true;
        return claim;
      });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(claimReady).toBe(false);
      expect(store.metadata(projectKey)).toBe("previous");
      child.kill();
      await exited;
      const claim = await preparing;
      store.mutate("next", "test_claim", () => {
        claim();
        return {};
      });
      expect(store.metadata(projectKey)).toBe("next");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { getHostModules } from "../../src/pi/host-modules.js";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeConfig } from "../../src/config/index.js";
import { loadResearch } from "../../src/client.js";
import type { Research } from "../../src/protocol/index.js";
import { processIdentity } from "../../src/process/identity.js";
import { type Runtime } from "../../src/supervisor/main.js";
import { researchOwnerState } from "../../src/supervisor/processes.js";
import { reconcileStoppedResearch } from "../../src/supervisor/recovery.js";
import {
  supervisorRunKey,
  type SupervisorRun,
} from "../../src/supervisor/run-record.js";
import { supervisorFixture } from "../support/supervisor.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("records a child startup failure before ownership even when the new research is stopped", async () => {
  const { startSupervisor } = await import("../../src/supervisor/detached.js");
  const f = await supervisorFixture();
  f.store.mutate(f.s.research_id, "new_research", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  await rm(join(f.root, ".git"), { recursive: true });
  await expect(
    startSupervisor(f.store.path, f.s.research_id),
  ).rejects.toThrow();
  expect(f.store.getResearch(f.s.research_id)).toMatchObject({
    status: "stopped",
    researcher_status: "stopped",
    supervisor_pid: null,
    supervisor_instance_id: null,
    last_error: { source: "supervisor", operation: "startup" },
  });
  expect(f.store.snapshot(f.s.research_id).timing.stopped_at).toEqual(
    expect.any(Number),
  );
  expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(false);
});

it("detaches Supervisor ownership from Pi and reads current configuration on restart", async () => {
  const { startSupervisor } = await import("../../src/supervisor/detached.js");
  const stop = async () => {
    const state = f.store.getResearch(f.s.research_id);
    const response = await fetch(state.supervisor_url + "/api/commands", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + f.store.issueToken(f.s.research_id, "admin"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        command: "stop",
        request_id: "stop-" + state.supervisor_instance_id,
      }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(
      () =>
        expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeNull(),
      { timeout: 10000 },
    );
  };
  const f = await supervisorFixture();
  f.store.mutate(f.s.research_id, "prepare", (m) => {
    m.research.status = "paused";
    m.research.pause_reason = "user";
    m.research.researcher_status = "failed";
    f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    return {};
  });
  f.onCleanup(async () => {
    const pid = f.store.getResearch(f.s.research_id).supervisor_pid;
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      await vi.waitFor(
        async () =>
          expect(
            await researchOwnerState({
              supervisor_pid: pid,
              supervisor_start_identity: f.store.getResearch(f.s.research_id)
                .supervisor_start_identity,
            }),
          ).toBe("stopped"),
        { timeout: 10_000 },
      );
      await reconcileStoppedResearch(f.store, f.s.research_id);
    }
  });
  // Simulate a frontend Pi that launches research and exits completely. The
  // detached child must outlive both that process and its startup IPC channel.
  const aliases = getHostModules().aliases;
  const startupInput =
    'First inspect "A".\nThen compare C:\\data\\test and <x> & y.';
  const launchScript = `
    import { createJiti } from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("jiti")).href)};
    import { pathToFileURL } from "node:url";
    const aliases = ${JSON.stringify(aliases)};
    const modules = {};
    for (const [name, path] of Object.entries(aliases)) modules[name] = await import(pathToFileURL(path).href);
    const loader = createJiti(${JSON.stringify(pathToFileURL(resolve("dist/process/bootstrap.js")).href)}, { tryNative: false, moduleCache: false, virtualModules: modules, alias: aliases });
    const { setHostModules } = await loader.import(${JSON.stringify(pathToFileURL(resolve("dist/pi/host-modules.js")).href)});
    setHostModules({ modules, aliases });
    const { startSupervisor } = await loader.import(${JSON.stringify(pathToFileURL(resolve("dist/supervisor/detached.js")).href)});
    await startSupervisor(${JSON.stringify(f.store.path)}, ${JSON.stringify(f.s.research_id)}, {startupInput: ${JSON.stringify(startupInput)}});
  `;
  await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", launchScript],
    { timeout: 15_000 },
  );
  expect(f.store.getResearch(f.s.research_id).supervisor_pid).not.toBe(
    process.pid,
  );
  expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeGreaterThan(
    0,
  );
  expect(f.store.getResearch(f.s.research_id).startup_input).toBe(startupInput);
  await expect(
    startSupervisor(f.store.path, f.s.research_id, {
      startupInput: "Rejected duplicate start",
    }),
  ).rejects.toThrow();
  expect(f.store.getResearch(f.s.research_id).startup_input).toBe(startupInput);
  const instance = f.store.getResearch(f.s.research_id).supervisor_instance_id!;
  f.store.mutate(f.s.research_id, "review_started", (m) => {
    f.store.saveReview(m, {
      review_id: "stopped-review",

      reviewer_id: "reviewer-test",
      decision: "approved" as const,
      research_id: f.s.research_id,
      worker_id: f.w.worker_id,
      status: "running",
      reviewed_commit: "a".repeat(40),

      feedback: "",
      session: null,
      created_at: Date.now(),
      finished_at: null,
      last_error: null,
    });
  });
  await stop();
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    last_error: { operation: "shutdown" },
    finished_at: expect.any(Number),
  });
  expect(f.store.getResearch(f.s.research_id).supervisor_pid).toBeNull();
  expect(
    f.store.metadata<SupervisorRun>(supervisorRunKey(f.s.research_id, instance))
      ?.exit?.reason,
  ).toBe("user_stop");
  expect(f.store.workers(f.s.research_id)[0]?.status).toBe("interrupted");
  const stopped = f.store.getResearch(f.s.research_id);
  const configDir = join(f.root, ".pi", "evoresearch");
  await mkdir(configDir, { recursive: true });
  const file = join(configDir, "config.jsonc");
  await writeFile(
    file,
    `{
      // Settings edited after stop.
      "llm": { "max_concurrent_requests": 2 },
      "roles": { "worker": { "model": "fixture/worker" } },
      "dashboard": { "basic_auth": { "username": "test", "password": "reload-secret" } },
    }`,
  );
  vi.stubEnv("PI_CODING_AGENT_DIR", join(f.root, "agent"));
  const reloaded = await loadResearch(f.s.research_id, {
    defaults: { model: "fixture/default", thinkingLevel: "low" },
  });
  expect(reloaded.research).toMatchObject({
    research_id: stopped.research_id,
    directory: stopped.directory,
    created_at: stopped.created_at,
    config: {
      effective: {
        llm: { max_concurrent_requests: 2 },
        roles: { worker: { model: "fixture/worker" } },
      },
      pi_model_defaults: { model: "fixture/default", thinkingLevel: "low" },
      sources: [{ scope: "project", path: file }],
    },
  });
  expect(reloaded.research).not.toHaveProperty("startup_input");
  expect(reloaded.research.supervisor_instance_id).not.toBe(instance);
  expect(reloaded.research.config.effective.dashboard).not.toHaveProperty(
    "basic_auth",
  );
  expect(
    f.store.snapshot(f.s.research_id, stopped.state_version).research.config,
  ).toEqual(stopped.config);
  expect(JSON.stringify(f.store.events(f.s.research_id, 0))).not.toContain(
    "reload-secret",
  );
  await stop();
});

it.each(["stop", "kill", "agent"] as const)(
  "drains a detached Supervisor's role, guard and command before recovery (%s)",
  async (ending) => {
    const { startSupervisor } =
      await import("../../src/supervisor/detached.js");
    const { subagentsPackagePath } =
      await import("../support/research-session.js");
    const f = await supervisorFixture();
    const agentDir = join(f.root, "agent");
    const pidFile = join(f.root, "command.pid");
    const commandScript = join(f.root, "command.cjs");
    const plugin = join(f.root, "provider.ts");
    await writeFile(
      commandScript,
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    // POSIX quoting is also supported by Pi's configured Git Bash on Windows.
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    const command =
      quote(process.execPath.replaceAll("\\", "/")) +
      " " +
      quote(commandScript.replaceAll("\\", "/"));
    await writeFile(
      plugin,
      `
      import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
      export default function(pi) {
        const provider = fauxProvider({provider:'fixture', models:[{id:'test',contextWindow:32768,maxTokens:4096}], tokensPerSecond:Infinity});
        provider.setResponses([fauxAssistantMessage(fauxToolCall('bash', {command:${JSON.stringify(command)}}), {stopReason:'toolUse'})]);
        pi.registerProvider(provider.provider);
      }
    `,
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [subagentsPackagePath],
        extensions: [plugin],
      }),
    );
    f.store.mutate(f.s.research_id, "prepare_process_test", (m) => {
      m.research.config = mergeConfig({
        dashboard: { port: 0 },
        roles: { researcher: { model: "fixture/test", thinkingLevel: "off" } },
      });
      f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    });
    let owner: Research | undefined;
    let runtime: Runtime | undefined;
    let commandPid: number | undefined;
    try {
      await startSupervisor(f.store.path, f.s.research_id);
      owner = f.store.getResearch(f.s.research_id);
      await vi.waitFor(
        async () => {
          commandPid = Number(await readFile(pidFile, "utf8"));
          expect(commandPid).toBeGreaterThan(0);
          runtime = f.store.metadata<Runtime>(
            "runtime:" + f.s.research_id + ":researcher",
          );
          expect(runtime?.guard_pid).toBeGreaterThan(0);
          expect(
            f.store.getResearch(f.s.research_id).researcher_session,
          ).not.toBeNull();
        },
        { timeout: 20_000, interval: 100 },
      );
      const commandStart = await processIdentity(commandPid!);
      if (ending === "agent") {
        process.kill(runtime!.pid!, "SIGKILL");
        await vi.waitFor(
          () =>
            expect(f.store.getResearch(f.s.research_id)).toMatchObject({
              researcher_status: "failed",
              last_error: { source: "researcher", operation: "run" },
            }),
          { timeout: 10_000 },
        );
        await vi.waitFor(
          () =>
            expect(
              f.store.metadata<Runtime>(
                "runtime:" + f.s.research_id + ":researcher",
              )?.cleanup?.status,
            ).toBe("confirmed"),
          { timeout: 15_000 },
        );
        expect(await researchOwnerState(owner)).toBe("alive");
        expect(
          await researchOwnerState({
            supervisor_pid: commandPid!,
            supervisor_start_identity: commandStart,
          }),
        ).toBe("stopped");
      }
      if (ending === "kill") process.kill(owner.supervisor_pid!, "SIGKILL");
      else {
        const response = await fetch(owner.supervisor_url + "/api/commands", {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " + f.store.issueToken(f.s.research_id, "admin"),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            command: "stop",
            request_id: "stop-with-command",
          }),
        });
        expect(response.status).toBe(200);
      }
      await vi.waitFor(
        async () => expect(await researchOwnerState(owner!)).toBe("stopped"),
        { timeout: 15_000 },
      );
      // The same recovery path is used by attach. It must not finish while
      // the disconnected role or its independent command guard is still alive.
      await reconcileStoppedResearch(f.store, f.s.research_id);
      const endedRuntime = f.store.metadata<Runtime>(
        "runtime:" + f.s.research_id + ":researcher",
      )!;
      expect(endedRuntime.launched_at).toBeGreaterThan(0);
      if (ending === "kill") expect(endedRuntime.exited_at).toBeNull();
      else
        expect(endedRuntime.exited_at).toBeGreaterThanOrEqual(
          endedRuntime.launched_at,
        );
      for (const [pid, start] of [
        [runtime!.pid, runtime!.start_identity],
        [runtime!.guard_pid, runtime!.guard_start_identity],
        [commandPid, commandStart],
      ] as const)
        expect(
          await researchOwnerState({
            supervisor_pid: pid!,
            supervisor_start_identity: start ?? null,
          }),
        ).toBe("stopped");
      expect(
        f.store.metadata<Runtime>("runtime:" + f.s.research_id + ":researcher")
          ?.cleanup?.status,
      ).toBe("confirmed");
      expect(f.store.getResearch(f.s.research_id)).toMatchObject({
        supervisor_pid: null,
        supervisor_url: null,
        researcher_status: "stopped",
      });
      expect(
        f.store.metadata<SupervisorRun>(
          supervisorRunKey(f.s.research_id, owner.supervisor_instance_id!),
        )?.exit?.reason,
      ).toBe(ending === "kill" ? "unclean_exit" : "user_stop");
      expect(f.store.pending(f.s.research_id, "supervisor")).toEqual([]);
      if (ending === "kill")
        expect(f.store.getResearch(f.s.research_id).last_error?.operation).toBe(
          "reconcile_interruption",
        );
      const version = f.store.getResearch(f.s.research_id).state_version;
      expect(await reconcileStoppedResearch(f.store, f.s.research_id)).toBe(
        false,
      );
      expect(f.store.getResearch(f.s.research_id).state_version).toBe(version);
    } finally {
      if (owner && (await researchOwnerState(owner)) !== "stopped") {
        try {
          process.kill(owner.supervisor_pid!, "SIGKILL");
        } catch {}
        await vi.waitFor(
          async () => expect(await researchOwnerState(owner!)).toBe("stopped"),
          { timeout: 10_000 },
        );
      }
      await reconcileStoppedResearch(f.store, f.s.research_id);
    }
  },
  60_000,
);

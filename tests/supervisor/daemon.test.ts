import type { RoleRuntime } from "../../src/supervisor/role-runtime.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { getHostModules } from "../../src/pi/host-modules.js";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { mergeConfig } from "../../src/config/index.js";
import { forkResearch } from "../../src/client.js";
import { git } from "../../src/git.js";
import { researchTask } from "../../src/task/index.js";
import { subagentsPackagePath } from "../support/research-session.js";
import {
  branchHash,
  readRecordedSession,
} from "../../src/pi/session-records.js";
import { sessionBranch } from "../../src/pi/context-entries.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import type { Research, SessionRef } from "../../src/protocol/index.js";
import { processIdentity } from "../../src/process/identity.js";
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

it.each(["summary", "history"] as const)(
  "forks with %s and current configuration after the detached Supervisor exits",
  verifyDetachedFork,
);

async function verifyDetachedFork(mode: "summary" | "history") {
  const { startSupervisor } = await import("../../src/supervisor/detached.js");
  const stop = async (researchId = f.s.research_id) => {
    const state = f.store.getResearch(researchId);
    const response = await fetch(state.supervisor_url + "/api/commands", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + f.store.issueToken(researchId, "admin"),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        command: "stop",
        request_id: "stop-" + state.supervisor_instance_id,
      }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(
      () => expect(f.store.getResearch(researchId).supervisor_pid).toBeNull(),
      { timeout: 10000 },
    );
  };
  const f = await supervisorFixture();
  const task = researchTask(f.s);
  const agentDir = join(f.root, "agent");
  const specPath = join(f.root, "research_spec.json");
  await git(f.root, ["switch", "-c", task.base_branch]);
  await git(f.root, ["config", "user.name", "Test"]);
  await git(f.root, ["config", "user.email", "test@example.invalid"]);
  await git(f.root, ["lfs", "install", "--local"]);
  await writeFile(join(f.root, ".gitignore"), "/.evoresearch/\n/agent/\n");
  await writeFile(task.path, task.raw);
  await writeFile(specPath, task.spec.raw);
  const baseline = join(f.root, task.base_branch);
  await mkdir(join(baseline, "run-1"), { recursive: true });
  await writeFile(
    join(baseline, "run-1", "metrics.json"),
    JSON.stringify({
      primary: { loss: 100 },
      auxiliary: { observation: null },
    }),
  );
  await writeFile(
    join(baseline, "result.json"),
    JSON.stringify({
      primary: { loss: 100 },
      auxiliary: { observation: [null] },
      selected_runs: [1],
    }),
  );
  await git(f.root, ["add", "."]);
  await git(f.root, ["commit", "-m", "Prepare baseline"]);
  const commit = (await git(f.root, ["rev-parse", "HEAD"])).trim();
  // Keep a saved native file fixture so a Pi format change exercises old history.
  const transcript = await readFile(
    new URL("../fixtures/researcher-fork-source.jsonl", import.meta.url),
    "utf8",
  );
  const [sourceHeader, ...records] = parseSessionEntries(transcript);
  if (sourceHeader?.type !== "session")
    throw new Error("Missing Researcher fixture header");
  const entries = records.filter((entry) => entry.type !== "session");
  const source: SessionRef = {
    file_path: join(agentDir, "previous-researcher.jsonl"),
    session_id: sourceHeader.id,
    leaf_id: "saved-answer",
    last_entry_id: entries.at(-1)!.id,
    branch_hash: branchHash(sessionBranch(entries, "saved-answer")),
  };
  const lateRecord = {
    type: "message",
    id: "unrecorded-reply",
    parentId: source.last_entry_id,
    timestamp: sourceHeader.timestamp,
    message: {
      role: "user",
      content: "Complete record beyond the saved boundary",
      timestamp: Date.parse(sourceHeader.timestamp),
    },
  };
  const originalSession =
    transcript +
    JSON.stringify(lateRecord) +
    '\n{"type":"message","content":"Unfinished tail';
  await writeFile(source.file_path, originalSession);
  const handoff = join(f.s.directory, "researcher_handoff.md");
  await mkdir(f.s.directory, { recursive: true });
  await writeFile(handoff, "Source handoff");
  f.store.mutate(f.s.research_id, "prepare", (m) => {
    m.research.baseline.commit = commit;
    m.research.research_specification.file_path = specPath;
    m.research.created_at -= 30_000;
    m.research.worker_launches = 3;
    m.research.researcher_session = source;
    m.research.status = "paused";
    m.research.pause_reason = "user";
    m.research.researcher_status = "failed";
    f.store.saveWorker(m, { ...f.w, status: "interrupted" });
    return {};
  });
  f.onCleanup(async () => {
    for (const research of f.store.researches()) {
      const pid = research.supervisor_pid;
      if (!pid) continue;
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      await vi.waitFor(
        async () =>
          expect(
            await researchOwnerState({
              supervisor_pid: pid,
              supervisor_start_identity: research.supervisor_start_identity,
            }),
          ).toBe("stopped"),
        { timeout: 10_000 },
      );
      await reconcileStoppedResearch(f.store, research.research_id);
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
  if (mode === "history") {
    const owner = f.store.getResearch(f.s.research_id);
    process.kill(owner.supervisor_pid!, "SIGKILL");
    await vi.waitFor(
      async () => expect(await researchOwnerState(owner)).toBe("stopped"),
      { timeout: 10_000 },
    );
  } else {
    await stop();
  }
  const beforeFork = f.store.getResearch(f.s.research_id);
  expect(beforeFork.researcher_session).toEqual(source);
  if (mode === "history")
    expect(
      f.store.metadata<SupervisorRun>(
        supervisorRunKey(f.s.research_id, instance),
      )?.exit,
    ).toBeUndefined();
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
  await git(f.root, ["add", ".pi"]);
  const taskWithNewLimit = task.raw.replace(
    "max_proposals: null",
    "max_proposals: 5",
  );
  await writeFile(task.path, taskWithNewLimit);
  await git(f.root, ["add", task.path]);
  await git(f.root, ["commit", "-m", "Update run configuration"]);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const provider = join(agentDir, "provider.ts");
  const firstRequest = join(agentDir, "first-request.json");
  await writeFile(
    provider,
    `
      import { writeFileSync } from "node:fs";
      import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
      export default function(pi) {
        const fixture = fauxProvider({
          provider: "fixture",
          models: [{ id: "default", contextWindow: 32768, maxTokens: 4096 }],
          tokensPerSecond: Infinity,
        });
        fixture.setResponses([
          ${mode === "summary" ? 'fauxAssistantMessage("Summary for the fork"),' : ""}
          (context) => {
            writeFileSync(${JSON.stringify(firstRequest)}, JSON.stringify(context.messages));
            return fauxAssistantMessage("Ready to continue");
          },
        ]);
        pi.registerProvider(fixture.provider);
      }
    `,
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [subagentsPackagePath],
      extensions: [provider],
    }),
  );
  const fork = await forkResearch(f.s.research_id, {
    defaults: { model: "fixture/default", thinkingLevel: "low" },
    ...(mode === "history"
      ? {
          researcherForkMode: mode,
          startupInput: "New fork startup guidance",
        }
      : {}),
  });
  const stopped = f.store.getResearch(f.s.research_id);
  expect(stopped).toMatchObject({
    status: "stopped",
    supervisor_pid: null,
    researcher_session: source,
  });
  expect(f.store.reviews(f.s.research_id)[0]).toMatchObject({
    status: "interrupted",
    last_error: {
      operation: mode === "history" ? "reconcile_interruption" : "shutdown",
    },
    finished_at: expect.any(Number),
  });
  expect(
    f.store.metadata<SupervisorRun>(supervisorRunKey(f.s.research_id, instance))
      ?.exit?.reason,
  ).toBe(mode === "history" ? "unclean_exit" : "user_stop");
  expect(f.store.workers(f.s.research_id)[0]?.status).toBe("interrupted");
  if (mode === "summary") expect(stopped).toEqual(beforeFork);
  expect(fork.research).toMatchObject({
    baseline: { commit },
    limits: { max_proposals: 5 },
    worker_launches: 0,
    config: {
      effective: {
        llm: { max_concurrent_requests: 2 },
        roles: { worker: { model: "fixture/worker" } },
      },
      pi_model_defaults: { model: "fixture/default", thinkingLevel: "low" },
      sources: [{ scope: "project", path: file }],
    },
  });
  const forkId = fork.research.research_id;
  expect(forkId).not.toBe(stopped.research_id);
  expect(fork.research.directory).not.toBe(stopped.directory);
  expect(fork.research.created_at).toBeGreaterThan(stopped.created_at);
  expect(fork.research.startup_input).toBe(
    mode === "history" ? "New fork startup guidance" : undefined,
  );
  expect(fork.research.supervisor_instance_id).not.toBe(instance);
  expect(fork.research.config.effective.dashboard).not.toHaveProperty(
    "basic_auth",
  );
  expect(
    f.store.snapshot(f.s.research_id, beforeFork.state_version).research.config,
  ).toEqual(stopped.config);
  expect(JSON.stringify(f.store.events(forkId, 0))).not.toContain(
    "reload-secret",
  );
  await vi.waitFor(
    async () => {
      const session = f.store.getResearch(forkId).researcher_session;
      expect(session?.file_path).toBeTruthy();
      expect(session?.file_path).not.toBe(source.file_path);
      expect(session?.session_id).not.toBe(source.session_id);
      const { manager, header } = readRecordedSession(
        session!,
        fork.research.directory,
      );
      const entries = manager.getEntries();
      const history = JSON.stringify(entries);
      expect(history).toContain("Ready to continue");
      expect(history).not.toContain("Unfinished tail");
      expect(history).not.toContain(
        "Complete record beyond the saved boundary",
      );
      const messages = await readFile(firstRequest, "utf8");
      expect(messages).toContain("Previous research handoff:");
      expect(messages).not.toContain("Original research conversation");
      if (mode === "summary") {
        expect(messages).toContain("Summary for the fork");
        expect(history).not.toContain("Original research conversation");
      } else {
        expect(header).toMatchObject({
          cwd: fork.research.directory,
          parentSession: source.file_path,
        });
        expect(history).toContain("Original research conversation");
        expect(history).toContain("Another branch within the saved history");
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: "custom",
            customType: "evoresearch.usage_scope",
            parentId: source.leaf_id,
            data: { session_id: session!.session_id },
          }),
        );
        expect(
          entries.filter((entry) => entry.type === "compaction"),
        ).toMatchObject([
          {
            id: "old-compaction",
            summary: "Previous compaction summary",
            firstKeptEntryId: "retained",
          },
        ]);
        expect(entries).toContainEqual(
          expect.objectContaining({
            type: "custom",
            customType: "evoresearch.inherited_metadata",
            data: expect.objectContaining({
              customType: "subagent-notify-pending",
            }),
          }),
        );
        expect(
          entries.filter((entry) => entry.type === "custom_message"),
        ).toHaveLength(0);
        expect(
          entries.findLast((entry) => entry.type === "model_change"),
        ).toMatchObject({
          provider: "fixture",
          modelId: "default",
        });
        expect(messages).toContain("Previous compaction summary");
        expect(messages).toContain("Retained before compaction");
        expect(messages).toContain("Archived tool result");
        expect(messages).toContain(
          "You direct asynchronous population research",
        );
        expect(messages).not.toContain("Old Researcher system prompt");
        expect(messages).not.toContain("Old compaction system checkpoint");
        expect(messages).not.toContain("old_lookup");
        expect(messages).toContain("Saved branch result");
        expect(messages).toContain("Continue from the inherited conversation");
        expect(messages).toContain("New fork startup guidance");
        expect(messages).not.toContain(
          "Another branch within the saved history",
        );
        expect(messages).not.toContain("Undelivered notice from old research");
        const usage = await new ResearchUsageReader().read([
          session!.file_path,
        ]);
        expect(usage.total_tokens).toBeLessThan(20_000);
        expect(usage.incomplete).toBe(false);
      }
    },
    { timeout: 12_000 },
  );
  await stop(forkId);
  expect(f.store.getResearch(stopped.research_id)).toEqual(stopped);
  expect(await readFile(source.file_path, "utf8")).toBe(originalSession);
}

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
    let runtime: RoleRuntime | undefined;
    let commandPid: number | undefined;
    try {
      await startSupervisor(f.store.path, f.s.research_id);
      owner = f.store.getResearch(f.s.research_id);
      await vi.waitFor(
        async () => {
          commandPid = Number(await readFile(pidFile, "utf8"));
          expect(commandPid).toBeGreaterThan(0);
          runtime = f.store.metadata<RoleRuntime>(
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
              f.store.metadata<RoleRuntime>(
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
      const endedRuntime = f.store.metadata<RoleRuntime>(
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
        f.store.metadata<RoleRuntime>(
          "runtime:" + f.s.research_id + ":researcher",
        )?.cleanup?.status,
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
      expect(f.store.runtimeStatus(f.s.research_id).evaluation_queue).toEqual(
        [],
      );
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

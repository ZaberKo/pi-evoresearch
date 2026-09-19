import { researchFixtureDocuments } from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { expect, it } from "vitest";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../src/store/index.js";
import { ResearchService } from "../src/supervisor/service.js";
import { startServer } from "../src/server/index.js";
import { mergeConfig } from "../src/config/index.js";
import { processIdentity } from "../src/util.js";
import type { Research, TaskSpec, TaskLimits } from "../src/protocol/index.js";

const cliPaths = [
  resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
  ...(process.env.EVORESEARCH_TEST_PI_CLI
    ? [process.env.EVORESEARCH_TEST_PI_CLI]
    : []),
];
it.each(cliPaths)(
  "real native Pi TUI returns to the host and user plugin after panel exit (%s)",
  async (cliPath) => {
    const root = mkdtempSync(join(tmpdir(), "evo-native-tui-"));
    const agentDir = join(root, "agent"),
      project = join(root, "project"),
      trace = join(root, "trace.jsonl");
    mkdirSync(project);
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ lastChangelogVersion: VERSION, quietStartup: true }),
    );
    writeFileSync(
      join(agentDir, "extensions", "user-plugin.js"),
      `
    import { appendFileSync } from "node:fs";
    export default function(pi) {
      pi.on("session_start", (_event, ctx) => ctx.ui.setWidget("user-plugin", ["USER-PLUGIN-WIDGET"]));
      pi.registerCommand("outside", { description: "Probe the ordinary host", handler: async (_args, ctx) => {
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ session: ctx.sessionManager.getSessionId(), hasUI: ctx.hasUI, cwd: ctx.cwd }) + "\\n");
        ctx.ui.notify("USER-PLUGIN-COMMAND", "info");
      }});
    }
  `,
    );
    const store = new Store(join(agentDir, "evoresearch", "state.sqlite"));
    const limits: TaskLimits = {
      max_workers: null,
      max_proposals: null,
      max_walltime: null,
      max_parallel_evaluations: null,
      evaluation_timeout_seconds: null,
    };
    const research: Research = {
      baseline: baselineFixture(project),
      research_id: "abcdefghijkl",
      directory: project,
      ...researchFixtureDocuments({
        title: "Native TUI fixture",
        repo: project,
        primary: [],
        base_branch: "evo-baseline-aaaaaaa",
        limits,
      } as unknown as TaskSpec),
      config: mergeConfig(),
      status: "paused",
      pause_reason: "user",
      created_at: Date.now(),
      state_version: 0,
      worker_launches: 0,
      researcher_generation: 1,
      researcher_session: null,
      researcher_status: "idle",
      limits,
      api_address: null,
      instance_id: "native-tui-fixture",
      process_id: process.pid,
      process_start_identity: await processIdentity(process.pid),
      last_error: null,
    };
    store.createResearch(research);
    const server = await startServer(
      store,
      new ResearchService(store, research.research_id),
    );
    store.mutate(research.research_id, "fixture.address", (m) => {
      m.research.api_address = server.address;
    });
    try {
      const { stdout } = await promisify(execFile)(
        "python3",
        [
          resolve("tests/fixtures/native-pi-tui.py"),
          process.execPath,
          cliPath,
          resolve("extensions/evoresearch.ts"),
          project,
          trace,
        ],
        {
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            PI_OFFLINE: "1",
            TERM: "xterm-256color",
            EVORESEARCH_ROLE: "",
          },
          timeout: 45000,
          maxBuffer: 1024 * 1024,
        },
      );
      const result = JSON.parse(stdout);
      expect(result.population).toBe(true);
      expect(result.researcher).toBe(true);
      expect(result.events).toHaveLength(3);
      expect(
        new Set(result.events.map((e: { session: string }) => e.session)).size,
      ).toBe(1);
      expect(
        result.events.every(
          (e: { hasUI: boolean; cwd: string }) => e.hasUI && e.cwd === project,
        ),
      ).toBe(true);
      // View/close/detach must not send prompts, pause/resume or launch another role.
      expect(store.getResearch(research.research_id).status).toBe("paused");
      expect(
        store.getResearch(research.research_id).researcher_session,
      ).toBeNull();
      expect(store.messages(research.research_id, false)).toEqual([]);
    } finally {
      await server.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);

import { git } from "../../src/git.js";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { expect, it } from "vitest";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../../src/store/index.js";
import { researchOwnerState } from "../../src/supervisor/processes.js";
import { sleep } from "../../src/util.js";
import { processIdentity } from "../../src/process/identity.js";
import { subagentsPackagePath } from "../support/research-session.js";

const piPackage = resolve("node_modules/@earendil-works/pi-coding-agent");
const piBin = JSON.parse(readFileSync(join(piPackage, "package.json"), "utf8"))
  .bin.pi as string;
const cliPaths = [
  resolve(piPackage, piBin),
  ...(process.env.EVORESEARCH_TEST_PI_CLI
    ? [process.env.EVORESEARCH_TEST_PI_CLI]
    : []),
];
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
it.each(
  cliPaths.flatMap((cliPath) =>
    ["regular", "fullscreen"].flatMap((mode) =>
      (hasTmux ? ["direct", "tmux"] : ["direct"]).map(
        (host) => [cliPath, mode, host] as const,
      ),
    ),
  ),
)(
  "real native Pi TUI returns to the host and user plugin after panel exit (%s, %s, %s)",
  async (cliPath, mode, host) => {
    const root = mkdtempSync(join(tmpdir(), "evo-native-tui-"));
    const agentDir = join(root, "agent"),
      project = join(root, "project"),
      trace = join(root, "trace.jsonl");
    mkdirSync(project);
    await git(project, ["init", "--quiet"]);
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        lastChangelogVersion: VERSION,
        quietStartup: true,
        packages: [subagentsPackagePath],
      }),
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
    await git(project, ["config", "user.name", "Test"]);
    await git(project, ["config", "user.email", "test@example.invalid"]);
    await git(project, ["lfs", "install", "--local"]);
    writeFileSync(
      join(project, ".gitattributes"),
      "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    );
    writeFileSync(join(project, ".gitignore"), "/.evoresearch/\n");
    await git(project, ["add", "."]);
    await git(project, ["commit", "--quiet", "-m", "initial"]);
    const branch =
      "evo-baseline-" +
      (await git(project, ["rev-parse", "HEAD"])).trim().slice(0, 7);
    await git(project, ["switch", "-c", branch]);
    writeFileSync(
      join(project, "research.md"),
      `---\nbase_branch: ${branch}\n---\n# Native TUI fixture\nExplore the prepared task.\n`,
    );
    writeFileSync(
      join(project, "research_spec.json"),
      JSON.stringify(researchSpecDocument({ loss: "min" }, [])),
    );
    const metrics = { primary: { loss: 1 }, auxiliary: {} };
    mkdirSync(join(project, branch, "run-1"), { recursive: true });
    writeFileSync(
      join(project, branch, "run-1", "metrics.json"),
      JSON.stringify(metrics),
    );
    writeFileSync(
      join(project, branch, "result.json"),
      JSON.stringify({ ...metrics, selected_runs: [1] }),
    );
    mkdirSync(join(project, ".pi", "evoresearch"), { recursive: true });
    // No network/model is needed for this UI test; role startup can report the unavailable model.
    writeFileSync(
      join(project, ".pi", "evoresearch", "config.json"),
      JSON.stringify({
        dashboard: { port: 0 },
        roles: {
          researcher: { model: "unavailable/test" },
          worker: { model: "unavailable/test" },
          reviewer: { model: "unavailable/test" },
        },
      }),
    );
    await git(project, ["add", "."]);
    await git(project, ["commit", "--quiet", "-m", "baseline"]);
    const store = new Store(join(agentDir, "evoresearch", "state.sqlite"));
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          resolve("tests/fixtures/native-pi-tui.ts"),
          process.execPath,
          cliPath,
          resolve("extensions/evoresearch.ts"),
          project,
          trace,
          mode,
          host,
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
      expect(result.commands).toEqual({
        help_check_errors: true,
        pause_resume: true,
        dashboard: true,
        start_picker: true,
        picker_reattach: true,
      });
      if (host === "tmux") {
        expect(result.tmux).toMatchObject({
          resized: true,
          details: true,
          scroll: true,
          mouse_restored: true,
        });
      }
      expect(result.events).toHaveLength(3);
      expect(
        new Set(result.events.map((e: { session: string }) => e.session)).size,
      ).toBe(1);
      expect(
        result.events.every(
          (e: { hasUI: boolean; cwd: string }) => e.hasUI && e.cwd === project,
        ),
      ).toBe(true);
      expect(store.researches()).toHaveLength(1);
      const research = store.researches()[0]!;
      expect(research.supervisor_pid).toBeNull();
      expect(
        store.metadata<{ exit?: { reason: string } }>(
          "supervisor_run:" +
            research.research_id +
            ":" +
            research.supervisor_instance_id,
        )?.exit?.reason,
      ).toBe("user_stop");
    } finally {
      // A failed PTY assertion must not leave this fixture's detached daemon
      // running after its database and worktree are removed.
      for (const research of store.researches()) {
        if (
          research.supervisor_pid &&
          (await processIdentity(research.supervisor_pid)) ===
            research.supervisor_start_identity
        ) {
          try {
            process.kill(research.supervisor_pid, "SIGTERM");
          } catch {}
          const deadline = Date.now() + 10_000;
          while (
            (await researchOwnerState(research)) !== "stopped" &&
            Date.now() < deadline
          )
            await sleep(50);
          if (
            (await researchOwnerState(research)) !== "stopped" &&
            (await processIdentity(research.supervisor_pid)) ===
              research.supervisor_start_identity
          ) {
            try {
              process.kill(research.supervisor_pid, "SIGKILL");
            } catch {}
          }
        }
      }
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);

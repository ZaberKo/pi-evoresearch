// Integration-only Pi host. Run the installed /evoresearch command through Pi's
// extension loader and session command dispatch, keeping the host alive like TUI.
import assert from "node:assert/strict";
import { join } from "node:path";
// Share the runtime's SQLite driver: loading another SQLite implementation in
// the same process can interfere with WAL ownership when connections close.
import Database from "better-sqlite3";
import {
  ModelRuntime,
  SettingsManager,
  createAgentSessionServices,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";
const cwd = process.cwd(),
  agentDir = process.env.PI_CODING_AGENT_DIR;
const settings = SettingsManager.create(cwd, agentDir);
const runtime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: join(agentDir, "models.json"),
  refreshOnCreate: false,
});
const services = await createAgentSessionServices({
  cwd,
  agentDir,
  settingsManager: settings,
  modelRuntime: runtime,
});
assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
const provider = settings.getDefaultProvider(),
  modelId = settings.getDefaultModel();
const { session } = await createAgentSessionFromServices({
  services,
  model: runtime.getModel(provider, modelId),
  thinkingLevel:
    settings.getModelThinkingLevel(provider, modelId) ??
    settings.getDefaultThinkingLevel(),
});
const extensionErrors = [];
await session.bindExtensions({
  ...(process.env.EVORESEARCH_TEST_FORK_FROM
    ? {
        uiContext: {
          select: async (title, choices) => {
            if (title === "How should the Researcher continue?") {
              assert.equal(choices[0], "Continue from summary");
              return choices[0];
            }
            assert.equal(title, "Start fresh or fork a stopped research?");
            const source = choices.find((choice) =>
              choice.startsWith(
                "Fork " + process.env.EVORESEARCH_TEST_FORK_FROM + " ·",
              ),
            );
            assert.ok(
              source,
              "The requested source research is missing from the fork picker",
            );
            return source;
          },
          notify: (message, kind) => {
            if (kind === "error") throw new Error(message);
          },
          custom: async () => {},
          setWidget() {},
          setStatus() {},
        },
      }
    : {}),
  onError: (error) => {
    extensionErrors.push(error);
    process.stderr.write(JSON.stringify(error) + "\n");
  },
});
await session.prompt(
  "/evoresearch " +
    process.argv
      .slice(2)
      .map((arg) => JSON.stringify(arg))
      .join(" "),
);
assert.deepEqual(extensionErrors, []);
const db = new Database(join(agentDir, "evoresearch", "state.sqlite"));
const rows = db
  .prepare("SELECT data FROM researches ORDER BY rowid DESC LIMIT 1")
  .all();
assert.ok(rows.length, "Pi command did not start a research");
const research = JSON.parse(rows[0].data);
assert.equal(
  research.directory,
  join(cwd, ".evoresearch", research.research_id),
);
assert.ok(research.supervisor_pid > 0, "Background Supervisor must be running");
assert.notEqual(
  research.supervisor_pid,
  process.pid,
  "Supervisor must run independently from the frontend Pi: " +
    JSON.stringify(research.last_error),
);
db.close();
process.stdout.write(JSON.stringify({ research_id: research.research_id }));
const keepAlive = setInterval(() => {}, 1000);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(keepAlive);
  await session.abort();
  await session.extensionRunner?.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  session.dispose();
}
process.once("SIGTERM", close);
process.once("SIGINT", close);

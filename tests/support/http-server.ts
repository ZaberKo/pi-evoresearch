import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import type { Research, TaskLimits } from "../../src/protocol/index.js";
import { startServer } from "../../src/server/index.js";
import { Store } from "../../src/store/index.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { baselineFixture } from "./baseline.js";

/** A real local HTTP server and database, owned by the calling test. */
export async function httpFixture(
  name = "researchone",
  getSession?: (target: string) => AgentSession | undefined,
  serverOptions: Parameters<typeof startServer>[2] = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "evo-http-")));
  let store: Store | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  // Register ownership before setup: a failed database/server creation must
  // still release the resources created earlier in the fixture.
  onTestFinished(async () => {
    try {
      await server?.close();
    } finally {
      try {
        store?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
  store = new Store(join(root, "state.db"));
  const web = join(root, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<h1>Research</h1>");
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const research: Research = {
    baseline: baselineFixture(root),
    research_id: name,
    directory: join(root, ".evoresearch", name),
    ...researchFixtureDocuments({
      repo: root,
      primary: [{ key: "loss", direction: "min", description: "" }],
      limits,
    }),
    config: mergeConfig({ dashboard: { port: 0 } }),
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
  mkdirSync(research.directory, { recursive: true });
  store.createResearch(research);
  const service = new ResearchService(store, name);
  server = await startServer(store, service, {
    webDirectory: web,
    getSession,
    ...serverOptions,
  });
  const token = server.browserToken ?? store.issueToken(name, "admin");
  const headers: Record<string, string> = serverOptions.apiOnly
    ? { Authorization: "Bearer " + token }
    : { "X-Evoresearch-Token": token };
  return {
    root,
    web,
    store,
    service,
    server,
    token,
    headers,
  };
}

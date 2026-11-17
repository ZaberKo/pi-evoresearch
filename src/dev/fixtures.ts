import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResearchStatus } from "../protocol/index.js";
import { startServer } from "../server/index.js";
import { Store } from "../store/index.js";
import { finishResearchRun } from "../supervisor/recovery.js";
import { ResearchService } from "../supervisor/service.js";
import { seedFixtureData } from "./fixture-data.js";
import { fixtureLiveSessions } from "./fixture-sessions.js";

async function applyFixtureState(
  store: Store,
  service: ResearchService,
  status: ResearchStatus,
) {
  const research = service.research();
  if (status === "stopped") {
    await finishResearchRun(
      store,
      research.research_id,
      research.supervisor_instance_id!,
      "user_stop",
    );
  } else if (status === "paused") {
    store.mutate(research.research_id, "agent_api_error", (m) => {
      service.lifecycle.researcherApiError(m, {
        source: "researcher",
        operation: "model_request",
        occurred_at: new Date().toISOString(),
        message: "HTTP 429: Demo model quota exhausted.",
      });
    });
  }
}

/** Shared experiment data, isolated from both Pi and the real research store. */
export async function startFixture(
  options: { status: ResearchStatus } & (
    { ui: "tui" } | { ui: "dashboard"; devOrigins: string[] }
  ),
) {
  const root = fileURLToPath(
    new URL("../../.evoresearch-fixtures/", import.meta.url),
  );
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "run-"));
  let store: Store | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      try {
        await server?.close();
      } finally {
        try {
          store?.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    })());
  try {
    store = new Store(join(directory, "state.sqlite"));
    const { status } = options;
    const { researchId, conversations, dashboard } = await seedFixtureData(
      store,
      directory,
    );
    const service = new ResearchService(store, researchId);
    await applyFixtureState(store, service, status);
    const live = fixtureLiveSessions(conversations, status);
    const readOnly = status === "stopped";
    server = await startServer(store, service, {
      dashboardConfig: dashboard,
      apiOnly: options.ui === "tui",
      host: "127.0.0.1",
      port: 0,
      readOnly,
      getRemoteSession: (target) => live.get(target),
      webDirectory: fileURLToPath(new URL("../../dist/web/", import.meta.url)),
      devOrigin: options.ui === "dashboard" ? options.devOrigins : undefined,
    });
    const { address, browserToken, viewerToken } = server;
    if (!readOnly)
      store.mutate(researchId, "demo_ready", (m) => {
        m.research.supervisor_url = address;
      });
    const token =
      browserToken ?? viewerToken ?? store.issueToken(researchId, "admin");
    return {
      connection: { research: service.research(), address, token, readOnly },
      dashboard,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

import { writeSessionFile } from "../support/session-file.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../../src/store/index.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { startServer } from "../../src/server/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research, TaskLimits } from "../../src/protocol/index.js";

export function isLiveSnapshotRequest(url: URL): boolean {
  return url.pathname === "/api/snapshot" && !url.searchParams.has("as_of");
}

export async function connectionFixture(createdAt = Date.now()) {
  const root = mkdtempSync(join(tmpdir(), "evo-browser-connection-"));
  let ownedStore: Store | undefined;
  let ownedServer: Awaited<ReturnType<typeof startServer>> | undefined;
  async function close() {
    try {
      await ownedServer?.close();
    } finally {
      try {
        ownedStore?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  try {
    const store = (ownedStore = new Store(join(root, "state.db")));
    const limits: TaskLimits = {
      max_concurrent_workers: null,
      max_proposals: null,
      max_walltime: null,
      max_parallel_evaluations: null,
      evaluation_timeout_seconds: null,
    };
    const research: Research = {
      baseline: baselineFixture(root),
      research_id: "auditresearch",
      directory: join(root, ".evoresearch", "auditresearch"),
      ...researchFixtureDocuments({
        repo: root,
        title: "Connection audit",

        base_branch: "evo-baseline-aaaaaaa",
        primary: [{ key: "loss", direction: "min", description: "Loss" }],
        auxiliary: [],
        limits,
      }),
      config: mergeConfig({ dashboard: { port: 0 } }),
      status: "running",
      pause_reason: null,
      created_at: createdAt,
      state_version: 0,
      worker_launches: 0,
      researcher_refresh_count: 1,
      researcher_session: null,
      researcher_status: "idle",
      limits,
      supervisor_url: null,
      supervisor_instance_id: "audit-instance",
      supervisor_pid: null,
      supervisor_start_identity: null,
      last_error: null,
    };
    store.createResearch(research);
    const service = new ResearchService(store, research.research_id);
    const server = (ownedServer = await startServer(store, service, {
      webDirectory: resolve("dist/web"),
    }));
    return {
      store,
      root,
      research,
      service,
      deliverPending() {
        const messages = store.messages(research.research_id, true);
        const path = join(root, "researcher.jsonl");
        const session = writeSessionFile(
          path,
          messages.map((message, index) => ({
            type: "custom_message",
            id: `notice-${index}`,
            parentId: index ? `notice-${index - 1}` : null,
            timestamp: new Date().toISOString(),
            customType: "evoresearch-inbox",
            content: message.text,
            display: true,
            details: { message_ids: [message.message_id] },
          })),
        );
        store.mutate(research.research_id, "session_updated", (m) => {
          m.research.researcher_session = session;
        });
        service.acknowledge(
          messages.map((m) => m.message_id),
          {
            role: "researcher",
            token: store.issueToken(research.research_id, "researcher"),
          },
          "delivered",
        );
      },
      stop: () =>
        store.mutate(research.research_id, "supervisor_closed", (m) => {
          m.research.status = "stopped";
          m.research.researcher_status = "stopped";
        }),
      url:
        server.address +
        "/?research=" +
        research.research_id +
        "#token=" +
        server.browserToken,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

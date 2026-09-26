import { resolve } from "node:path";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { startServer } from "./index.js";
import type { Connection } from "../client.js";
import { existsSync } from "node:fs";
import { projectIdentity } from "../supervisor/project.js";
import { researchTask } from "../task/index.js";

export async function latestProjectResearch(
  dbPath: string,
  cwd: string,
): Promise<string | undefined> {
  if (!existsSync(dbPath)) return;
  const project = await projectIdentity(cwd);
  const store = new Store(dbPath);
  try {
    for (const research of store
      .researches()
      .sort((a, b) => b.created_at - a.created_at)) {
      try {
        if ((await projectIdentity(researchTask(research).repo)) === project)
          return research.research_id;
      } catch {
        /* An unrelated project's repository may no longer exist. */
      }
    }
  } finally {
    store.close();
  }
}

interface Viewer {
  connection: Connection;
  close(): Promise<void>;
}
const key = Symbol.for("pi-evoresearch:history-viewers");
const shared = globalThis as typeof globalThis & {
  [key]?: Map<string, Promise<Viewer>>;
};
const viewers = (shared[key] ??= new Map());

/** Serve saved state without starting a Supervisor, Agent, or reconciliation. */
export async function openHistoryViewer(
  dbPath: string,
  researchId: string,
): Promise<Connection> {
  const identity = resolve(dbPath) + ":" + researchId;
  let opening = viewers.get(identity);
  if (!opening) {
    opening = (async () => {
      const store = new Store(dbPath);
      try {
        const research = store.getResearch(researchId);
        const server = await startServer(
          store,
          new ResearchService(store, researchId),
          { readOnly: true },
        );
        return {
          connection: {
            research,
            address: server.address,
            token: store.issueToken(researchId, "admin"),
            readOnly: true,
          },
          async close() {
            try {
              server.server.closeAllConnections();
              await server.close();
            } finally {
              store.close();
            }
          },
        };
      } catch (error) {
        store.close();
        throw error;
      }
    })();
    viewers.set(identity, opening);
    void opening.catch(() => {
      if (viewers.get(identity) === opening) viewers.delete(identity);
    });
  }
  return (await opening).connection;
}

export async function closeHistoryViewers(): Promise<void> {
  const active = [...viewers.values()];
  viewers.clear();
  await Promise.all(
    active.map(async (opening) => {
      const viewer = await opening.catch(() => undefined);
      await viewer?.close();
    }),
  );
}

/** Release a saved viewer before the same project starts using its configured port. */
export async function closeHistoryViewer(
  dbPath: string,
  researchId: string,
): Promise<void> {
  const identity = resolve(dbPath) + ":" + researchId;
  const opening = viewers.get(identity);
  if (!opening) return;
  viewers.delete(identity);
  const viewer = await opening.catch(() => undefined);
  await viewer?.close();
}

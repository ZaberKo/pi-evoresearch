import { resolve } from "node:path";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { startServer } from "./index.js";
import type { Research } from "../protocol/index.js";
import type { Connection } from "../client.js";
import { existsSync } from "node:fs";
import { projectIdentity } from "../supervisor/project.js";
import { researchTask } from "../task/index.js";
import { reconcileStoppedResearch } from "../supervisor/recovery.js";

export async function projectResearches(
  dbPath: string,
  cwd: string,
): Promise<Research[]> {
  if (!existsSync(dbPath)) return [];
  const project = await projectIdentity(cwd);
  const store = new Store(dbPath);
  try {
    const matches: Research[] = [];
    for (const research of store
      .researches()
      .sort((a, b) => b.created_at - a.created_at)) {
      try {
        if ((await projectIdentity(researchTask(research).repo)) !== project)
          continue;
      } catch {
        /* An unrelated project's repository may no longer exist. */
        continue;
      }
      await reconcileStoppedResearch(store, research.research_id);
      matches.push(store.getResearch(research.research_id));
    }
    return matches;
  } finally {
    store.close();
  }
}

interface Viewer {
  connection: Connection;
  isCurrent(): boolean;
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
  if (opening) {
    const viewer = await opening;
    if (viewer.isCurrent()) return viewer.connection;
    if (viewers.get(identity) === opening) {
      viewers.delete(identity);
      await viewer.close();
    }
    return openHistoryViewer(dbPath, researchId);
  }
  if (!opening) {
    opening = (async () => {
      const store = new Store(dbPath);
      try {
        const research = store.getResearch(researchId);
        const service = new ResearchService(store, researchId);
        const options = {
          readOnly: true,
          host: "127.0.0.1",
          port: 0,
          apiOnly: true,
        };
        const server = await startServer(store, service, options);
        const token = server.viewerToken!;
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= (async () => {
            try {
              await server.close();
            } finally {
              store.close();
            }
          })());
        return {
          connection: {
            research,
            address: server.address,
            token,
            readOnly: true,
          },
          // A local load can replace the instance before connecting its UI.
          // Check only on explicit reopen; there is no saved-view polling.
          isCurrent: () =>
            !store.closed &&
            service.research().supervisor_instance_id ===
              research.supervisor_instance_id,
          close,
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

/** Release this Pi's saved viewer when its attachment is replaced or detached. */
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

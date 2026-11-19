import { resolve } from "node:path";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { startServer } from "./index.js";
import type { Connection } from "../client.js";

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
          // A viewer can open before the Supervisor claims a new research.
          // Recheck the instance on explicit reopen.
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

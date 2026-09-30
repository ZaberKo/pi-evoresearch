import { resolve } from "node:path";
import type { Connection } from "../client.js";
import { isResearchStopped } from "../domain/research.js";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { researchOwnerState } from "../supervisor/lifecycle.js";
import { startServer } from "./index.js";

interface Dashboard {
  connection: Connection;
  close(): Promise<void>;
}
// Pi reload keeps listeners in this process; quit/detach explicitly closes them.
const key = Symbol.for("pi-evoresearch:dashboards");
const root = globalThis as typeof globalThis & {
  [key]?: Map<string, Promise<Dashboard>>;
};
const dashboards = (root[key] ??= new Map());

export async function openDashboard(
  dbPath: string,
  connection: Connection,
  options: { webDirectory?: string } = {},
): Promise<Connection> {
  const identity = resolve(dbPath) + ":" + connection.research.research_id;
  let opening = dashboards.get(identity);
  if (!opening) {
    opening = (async () => {
      const store = new Store(dbPath);
      let timer: ReturnType<typeof setInterval> | undefined;
      try {
        const researchId = connection.research.research_id;
        const service = new ResearchService(store, researchId);
        const serverOptions = {
          webDirectory: options.webDirectory,
          readOnly: connection.readOnly,
          apiProxy: connection.readOnly ? undefined : connection.address,
          devOrigin: process.env.EVORESEARCH_DEV_ORIGIN,
        };
        const server = await startServer(store, service, serverOptions).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EADDRINUSE") throw error;
            return startServer(store, service, { ...serverOptions, port: 0 });
          },
        );
        let closing: Promise<void> | undefined;
        const close = () =>
          (closing ??= (async () => {
            if (timer) clearInterval(timer);
            try {
              server.server.closeAllConnections();
              await server.close();
            } finally {
              store.close();
            }
          })());
        if (!connection.readOnly) {
          let checking = false;
          timer = setInterval(() => {
            if (checking || closing) return;
            checking = true;
            void (async () => {
              const current = service.research();
              if (
                isResearchStopped(current) ||
                current.instance_id !== connection.research.instance_id ||
                current.api_address !== connection.address ||
                (await researchOwnerState(current)) === "stopped"
              ) {
                if (dashboards.get(identity) === opening)
                  dashboards.delete(identity);
                await close();
              }
            })()
              .catch(() => {
                if (dashboards.get(identity) === opening)
                  dashboards.delete(identity);
                return close();
              })
              .finally(() => {
                checking = false;
              });
          }, 250);
          timer.unref();
        }
        return {
          connection: { ...connection, address: server.address },
          close,
        };
      } catch (error) {
        if (timer) clearInterval(timer);
        store.close();
        throw error;
      }
    })();
    dashboards.set(identity, opening);
    void opening.catch(() => {
      if (dashboards.get(identity) === opening) dashboards.delete(identity);
    });
  }
  return (await opening).connection;
}

export async function closeDashboards(): Promise<void> {
  const active = [...dashboards.values()];
  dashboards.clear();
  await Promise.all(
    active.map(async (opening) => {
      const dashboard = await opening.catch(() => undefined);
      await dashboard?.close();
    }),
  );
}

import type { DashboardConfig } from "../protocol/index.js";
import { resolve } from "node:path";
import type { Connection } from "../client.js";
import { isResearchStopped } from "../domain/research.js";
import { Store } from "../store/index.js";
import { ResearchService } from "../supervisor/service.js";
import { researchOwnerState } from "../supervisor/processes.js";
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
  options: { dashboardConfig: DashboardConfig; webDirectory?: string },
): Promise<Connection> {
  const identity = resolve(dbPath) + ":" + connection.research.research_id;
  let opening = dashboards.get(identity);
  if (!opening) {
    opening = (async () => {
      const store = new Store(dbPath);
      let timer: ReturnType<typeof setInterval> | undefined;
      let closing: Promise<void> | undefined;
      try {
        const researchId = connection.research.research_id;
        const service = new ResearchService(store, researchId);
        const current = service.research();
        if (
          current.supervisor_instance_id !==
            connection.research.supervisor_instance_id ||
          (!connection.readOnly &&
            (isResearchStopped(current) ||
              current.supervisor_url !== connection.address ||
              (await researchOwnerState(current)) === "stopped"))
        )
          throw new Error(
            "This attachment is no longer active. Run /evoresearch attach again before opening the dashboard.",
          );
        const serverOptions = {
          dashboardConfig: options.dashboardConfig,
          webDirectory: options.webDirectory,
          readOnly: connection.readOnly,
          apiProxy: connection.readOnly ? undefined : connection.address,
          apiProxyToken: connection.readOnly ? undefined : connection.token,
          devOrigin: process.env.EVORESEARCH_DEV_ORIGIN,
        };
        const server = await startServer(store, service, serverOptions).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EADDRINUSE") throw error;
            return startServer(store, service, { ...serverOptions, port: 0 });
          },
        );
        const close = () =>
          (closing ??= (async () => {
            if (timer) clearInterval(timer);
            try {
              await server.close();
            } finally {
              store.close();
            }
          })());
        if (!connection.readOnly) {
          // Normal stop/switch/detach closes this listener in the host. Only
          // watch for a lost background process; saved viewers need no polling.
          let checking = false;
          timer = setInterval(() => {
            if (checking || closing) return;
            checking = true;
            void (async () => {
              if ((await researchOwnerState(current)) !== "stopped") return;
              if (dashboards.get(identity) === opening)
                dashboards.delete(identity);
              await close();
            })()
              .finally(() => {
                checking = false;
              })
              .catch(() => undefined);
          }, 1000);
          timer.unref();
        }
        return {
          connection: {
            ...connection,
            address: server.address,
            token: server.browserToken ?? "",
          },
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

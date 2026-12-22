import { fileURLToPath } from "node:url";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { createServer, type ViteDevServer } from "vite";
import type { ResearchStatus } from "../src/protocol/index.js";
import type { FixtureSize } from "../src/dev/fixture-data.js";
import { dashboardTls } from "../src/server/tls.js";

const root = fileURLToPath(new URL("./", import.meta.url));

function apiProxy(target: string) {
  return { "/api": { target, changeOrigin: true, secure: false } };
}

export async function previewLiveDashboard(target: string) {
  const vite = await createServer({
    root,
    server: {
      host: "127.0.0.1",
      https: await dashboardTls(null),
      proxy: apiProxy(target),
    },
  });
  await vite.listen();
  console.log(
    `Live Dashboard: ${target}\nActions here affect the connected research. Open the local URL with the Dashboard's /#token=… fragment.`,
  );
  vite.printUrls();
}

export async function previewDashboard(
  status: ResearchStatus,
  size: FixtureSize,
  refreshCache: boolean,
) {
  // Keep the disposable data and Vite in one process, with one shutdown path.
  const devOrigins: string[] = [];
  const httpsServer = createHttpsServer(await dashboardTls(null));
  const { startFixture } = await import("../src/dev/fixtures.js");
  const fixture = await startFixture({
    ui: "dashboard",
    status,
    size,
    refreshCache,
    report: console.log,
    devOrigins,
  });
  const connections = new Set<Duplex>();
  httpsServer.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  let vite: ViteDevServer | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      try {
        await vite?.close();
      } finally {
        try {
          const closed = httpsServer.listening
            ? new Promise<void>((done) => httpsServer.close(() => done()))
            : Promise.resolve();
          httpsServer.closeAllConnections();
          for (const socket of connections) socket.destroy();
          await closed;
        } finally {
          await fixture.close();
        }
      }
    })());
  }

  function listen(port: number) {
    return new Promise<void>((done, reject) => {
      const ready = () => {
        httpsServer.off("error", failed);
        done();
      };
      const failed = (error: Error) => {
        httpsServer.off("listening", ready);
        reject(error);
      };
      httpsServer.once("listening", ready);
      httpsServer.once("error", failed);
      httpsServer.listen(port, "127.0.0.1");
    });
  }

  try {
    vite = await createServer({
      root,
      server: {
        // Middleware mode leaves process signals and both HTTPS servers under our ownership.
        middlewareMode: true,
        hmr: { server: httpsServer },
        proxy: apiProxy(fixture.connection.address),
      },
    });
    httpsServer.on("request", vite.middlewares);
    try {
      await listen(5173);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      await listen(0);
    }
    const bound = httpsServer.address();
    if (!bound || typeof bound === "string") throw new Error("No Vite address");
    const origin = "https://127.0.0.1:" + bound.port;
    devOrigins.push(origin, "https://localhost:" + bound.port);
    process.stdout.write(
      `\nDashboard ready (${status} demo${size === "10k" ? ", 10,000 Workers" : ""}).\n` +
        origin +
        "/#token=" +
        encodeURIComponent(fixture.connection.token) +
        "\nOpen the complete link above. Frontend changes update automatically.\n" +
        "Ctrl+C stops both the webpage server and demo data server.\n",
    );
    const stop = () =>
      void close().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (process.platform === "win32") process.once("SIGBREAK", stop);
  } catch (error) {
    await close();
    throw error;
  }
}

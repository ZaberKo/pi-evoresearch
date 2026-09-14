import { fileURLToPath } from "node:url";
import { createServer as createHttpServer } from "node:http";
import { createServer, type ViteDevServer } from "vite";
import { startFixture } from "../src/dev/fixtures.js";

// Keep the disposable data and Vite in one process, with one shutdown path.
const options = { devOrigins: [] as string[] };
const fixture = await startFixture(options);
const http = createHttpServer();
let vite: ViteDevServer | undefined;
let closing: Promise<void> | undefined;
function close() {
  return (closing ??= (async () => {
    try {
      await vite?.close();
    } finally {
      try {
        http.closeAllConnections();
        if (http.listening)
          await new Promise<void>((done) => http.close(() => done()));
      } finally {
        await fixture.close();
      }
    }
  })());
}

function listen(port: number) {
  return new Promise<void>((done, reject) => {
    const ready = () => {
      http.off("error", failed);
      done();
    };
    const failed = (error: Error) => {
      http.off("listening", ready);
      reject(error);
    };
    http.once("listening", ready);
    http.once("error", failed);
    http.listen(port, "127.0.0.1");
  });
}

try {
  vite = await createServer({
    root: fileURLToPath(new URL("./", import.meta.url)),
    server: {
      // Middleware mode leaves process signals and both HTTP servers under our ownership.
      middlewareMode: true,
      hmr: { server: http },
      proxy: { "/api": { target: fixture.address, changeOrigin: true } },
    },
  });
  http.on("request", vite.middlewares);
  try {
    await listen(5173);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    await listen(0);
  }
  const bound = http.address();
  if (!bound || typeof bound === "string") throw new Error("No Vite address");
  const origin = "http://127.0.0.1:" + bound.port;
  options.devOrigins.push(origin, "http://localhost:" + bound.port);
  process.stdout.write(
    "\nDashboard ready (demo data; no Pi, models or experiments).\n" +
      origin +
      "/#token=" +
      encodeURIComponent(fixture.token) +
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

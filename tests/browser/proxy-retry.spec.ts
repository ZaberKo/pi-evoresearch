import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
import { startServer } from "../../src/server/index.js";
import { connectionFixture } from "./connection-fixture.js";

test("automatically reconnects after an upstream socket failure", async ({
  page,
}) => {
  const f = await connectionFixture();
  let requests = 0;
  const upstream = createServer((req, res) => {
    if (req.url === "/api/snapshot") {
      if (++requests === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(f.store.snapshot(f.research.research_id)));
    } else if (req.url?.startsWith("/api/events")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  let frontend: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;
    frontend = await startServer(f.store, f.service, {
      port: 0,
      webDirectory: resolve("dist/web"),
      apiProxy: "http://127.0.0.1:" + port,
      apiProxyToken: "supervisor-token",
    });
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/api/snapshot"))
        statuses.push(response.status());
    });
    await page.goto(frontend.address + "/#token=" + frontend.browserToken);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    expect(statuses).toEqual([502, 200]);
    expect(requests).toBe(2);
  } finally {
    await page.close();
    await frontend?.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await f.close();
  }
});

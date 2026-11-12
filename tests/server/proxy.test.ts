import { useTestHttps } from "../support/https.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, onTestFinished } from "vitest";
import { httpFixture } from "../support/http-server.js";

useTestHttps();

it("reports transient upstream transport failures as retryable gateway errors", async () => {
  let requests = 0;
  const upstream = createServer((req, res) => {
    expect(req.headers.authorization).toBe("Bearer supervisor-token");
    if (++requests === 1) {
      req.socket.destroy();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ recovered: true }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
        upstream.closeAllConnections();
      }),
  );
  const port = (upstream.address() as { port: number }).port;
  const f = await httpFixture("proxy-retry", undefined, {
    apiProxy: "http://127.0.0.1:" + port,
    apiProxyToken: "supervisor-token",
  });
  const read = () =>
    fetch(f.server.address + "/api/snapshot", { headers: f.headers });
  const failed = await read();
  expect(failed.status).toBe(502);
  expect(await failed.json()).toMatchObject({ code: "bad_gateway" });
  const recovered = await read();
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toEqual({ recovered: true });
  const unauthorized = await fetch(f.server.address + "/api/snapshot");
  expect(unauthorized.status).toBe(403);
  expect(requests).toBe(2);
});

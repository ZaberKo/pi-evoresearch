import { useTestHttps } from "../support/https.js";
import { expect, it } from "vitest";
import { mergeConfig } from "../../src/config/index.js";
import { httpFixture } from "../support/http-server.js";

useTestHttps();

const credentials = { username: "研究员", password: "secret:password" };
const basic = {
  Authorization:
    "Basic " +
    Buffer.from(credentials.username + ":" + credentials.password).toString(
      "base64",
    ),
};

it("requires both Basic login and the per-server token, including proxied requests", async () => {
  const owner = await httpFixture("basic-owner", undefined, { apiOnly: true });
  const f = await httpFixture("basic-dashboard", undefined, {
    dashboardConfig: mergeConfig({
      dashboard: { port: 0, basic_auth: credentials },
    }).effective.dashboard,
    apiProxy: owner.server.address,
    apiProxyToken: owner.token,
  });
  const request = (
    path: string,
    headers?: Record<string, string>,
    init?: RequestInit,
  ) => fetch(f.server.address + path, { ...init, headers });
  const unauthorized = await request("/");
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("www-authenticate")).toContain(
    'charset="UTF-8"',
  );
  expect((await request("/api/meta")).status).toBe(401);
  expect(
    (
      await request("/", {
        Authorization:
          "Basic " + Buffer.from("wrong:password").toString("base64"),
      })
    ).status,
  ).toBe(401);
  expect((await request("/", basic)).status).toBe(200);
  const meta = await (await request("/api/meta", basic)).json();
  expect(meta.dashboard.basic_auth).toBe(true);
  expect(JSON.stringify(meta)).not.toContain(credentials.password);
  expect((await request("/api/snapshot", f.headers)).status).toBe(401);
  expect((await request("/api/snapshot", basic)).status).toBe(403);
  expect(
    (
      await request("/api/snapshot", {
        ...basic,
        "X-Evoresearch-Token": owner.token,
      })
    ).status,
  ).toBe(403);
  const headers = { ...basic, "X-Evoresearch-Token": f.token };
  expect((await request("/api/snapshot", headers)).status).toBe(200);
  expect(
    (
      await request("/api/snapshot", {
        ...headers,
        Origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request("/api/commands", headers, {
        method: "POST",
        body: JSON.stringify({ command: "pause", request_id: "basic-pause" }),
      })
    ).status,
  ).toBe(200);
  expect(owner.service.research().status).toBe("paused");
  const controller = new AbortController();
  try {
    const response = await request("/api/events", headers, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "event:",
    );
    await reader.cancel();
  } finally {
    controller.abort();
  }
});

it("never records login credentials in the research snapshot or initial event", async () => {
  const f = await httpFixture();
  const research = {
    ...f.service.research(),
    research_id: "credential-check",
    config: mergeConfig({ dashboard: { basic_auth: credentials } }),
  };
  f.store.createResearch(research);
  const saved = f.store.getResearch(research.research_id);
  expect(saved.config.effective.dashboard).toEqual({
    host: "127.0.0.1",
    port: 40233,
    tls: null,
  });
  const stored = JSON.stringify([
    saved,
    f.store.events(research.research_id, 0),
    f.store.snapshot(research.research_id),
  ]);
  expect(stored).not.toContain(credentials.username);
  expect(stored).not.toContain(credentials.password);
  expect(stored).not.toContain("basic_auth");
});

it("accepts a hostname, keeps its URL and includes it in the generated certificate", async () => {
  const f = await httpFixture("hostname", undefined, {
    dashboardConfig: mergeConfig({ dashboard: { host: "localhost", port: 0 } })
      .effective.dashboard,
  });
  expect(new URL(f.server.address).hostname).toBe("localhost");
  expect(
    (await fetch(f.server.address + "/api/snapshot", { headers: f.headers }))
      .status,
  ).toBe(200);
  const { X509Certificate } = await import("node:crypto");
  const { dashboardTls } = await import("../../src/server/tls.js");
  const certificate = await dashboardTls(null, "research.example.com");
  expect(
    new X509Certificate(certificate.cert).checkHost("research.example.com"),
  ).toBe("research.example.com");
});

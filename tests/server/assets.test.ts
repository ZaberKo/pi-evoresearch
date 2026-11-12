import { useTestHttps } from "../support/https.js";
import { expect, it } from "vitest";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { httpFixture as fixture } from "../support/http-server.js";

useTestHttps();

it("serves page navigation with uncached HTML and the dashboard security policy", async () => {
  const { server } = await fixture();
  for (const route of ["/", "/agents", "/population?worker=example"]) {
    const response = await fetch(server.address + route);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<h1>Research</h1>");
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  }
});

it("serves built JavaScript as an immutable asset instead of the page fallback", async () => {
  const { web, server } = await fixture();
  mkdirSync(join(web, "assets"));
  writeFileSync(
    join(web, "assets", "dashboard-abc123.js"),
    "console.log('dashboard');",
  );
  const response = await fetch(server.address + "/assets/dashboard-abc123.js");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("console.log('dashboard');");
  expect(response.headers.get("content-type")).toBe(
    "text/javascript; charset=utf-8",
  );
  expect(response.headers.get("cache-control")).toContain("immutable");
});

it("returns not found for a missing file or an existing directory without an index", async () => {
  const { web, server } = await fixture();
  mkdirSync(join(web, "empty"));
  for (const path of ["/missing.js", "/empty", "/empty/"]) {
    const response = await fetch(server.address + path);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "not_found" });
  }
});

it("rejects encoded path traversal and malformed percent encoding", async () => {
  const { root, server } = await fixture();
  writeFileSync(join(root, "secret.js"), "secret");
  const escaped = await fetch(server.address + "/%2e%2e%2fsecret.js");
  expect(escaped.status).toBe(403);
  expect(await escaped.text()).not.toContain("secret");
  expect((await fetch(server.address + "/%ZZ")).status).toBe(400);
});

it("rejects static asset symlinks that escape the built web directory", async () => {
  const { root, server } = await fixture();
  writeFileSync(join(root, "secret.js"), "secret");
  symlinkSync(join(root, "secret.js"), join(root, "web", "escape.js"));
  expect((await fetch(server.address + "/escape.js")).status).toBe(403);
});

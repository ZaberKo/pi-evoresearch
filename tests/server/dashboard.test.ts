import { afterEach, expect, it, vi } from "vitest";
import { openDashboard, closeDashboards } from "../../src/server/dashboard.js";
import { httpFixture } from "../support/http-server.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Connection } from "../../src/client.js";

afterEach(closeDashboards);

async function fixture() {
  const stopped = vi.fn();
  const f = await httpFixture("dashboard", undefined, {
    apiOnly: true,
    onStop: stopped,
  });
  const start = await processIdentity(process.pid);
  f.store.mutate(f.service.researchId, "owner_ready", (m) => {
    m.research.api_address = f.server.address;
    m.research.process_id = process.pid;
    m.research.process_start_identity = start;
    // Pick a fixed frontend port distinct from the owner's ephemeral API.
    m.research.config.effective.dashboard_port = 0;
  });
  const connection: Connection = {
    research: f.service.research(),
    address: f.server.address,
    token: f.token,
  };
  return { ...f, connection, stopped };
}

it("opens a separate frontend on demand, proxies authenticated commands, and releases only its own listener", async () => {
  const f = await fixture();
  expect((await fetch(f.server.address + "/agents")).status).toBe(404);
  const dashboard = await openDashboard(f.store.path, f.connection, {
    webDirectory: f.web,
  });
  expect(dashboard.address).not.toBe(f.server.address);
  expect((await openDashboard(f.store.path, f.connection)).address).toBe(
    dashboard.address,
  );
  expect((await fetch(dashboard.address + "/agents")).status).toBe(200);
  expect((await fetch(dashboard.address + "/api/snapshot")).status).toBe(403);
  expect(
    (await fetch(dashboard.address + "/api/snapshot", { headers: f.headers }))
      .status,
  ).toBe(200);
  expect(
    (
      await fetch(dashboard.address + "/api/snapshot", {
        headers: { ...f.headers, Origin: "https://evil.example" },
      })
    ).status,
  ).toBe(403);
  const login = await fetch(dashboard.address + "/api/session", {
    method: "POST",
    body: JSON.stringify({ token: f.token }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const pause = { command: "pause", request_id: "pause-from-dashboard" };
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: { Cookie: cookie },
        body: JSON.stringify(pause),
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: { Cookie: cookie, Origin: dashboard.address },
        body: JSON.stringify(pause),
      })
    ).status,
  ).toBe(200);
  expect(f.service.research().pause_reason).toBe("user");
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify({
          command: "stop",
          request_id: "stop-from-browser",
        }),
      })
    ).status,
  ).toBe(200);
  expect(f.stopped).toHaveBeenCalledOnce();
  await closeDashboards();
  await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
  expect((await fetch(f.server.address + "/api/meta")).status).toBe(200);
});

it("streams SSE and closes the frontend when a different client stops the research", async () => {
  const f = await fixture();
  const dashboard = await openDashboard(f.store.path, f.connection);
  const controller = new AbortController();
  const response = await fetch(dashboard.address + "/api/events", {
    headers: f.headers,
    signal: controller.signal,
  });
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    ": connected",
  );
  controller.abort();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
    m.research.api_address = null;
    m.research.process_id = null;
    m.research.process_start_identity = null;
  });
  await vi.waitFor(
    async () => {
      await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
    },
    { timeout: 3000 },
  );
});

it("can explicitly reopen a stopped research read-only and closes it on frontend shutdown", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  const dashboard = await openDashboard(f.store.path, {
    ...f.connection,
    readOnly: true,
  });
  const meta = await (await fetch(dashboard.address + "/api/meta")).json();
  expect(meta.read_only).toBe(true);
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify({ command: "resume", request_id: "no-resume" }),
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(dashboard.address + "/api/snapshot", { headers: f.headers }))
      .status,
  ).toBe(200);
  await closeDashboards();
  await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
});

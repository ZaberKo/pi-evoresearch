import { afterEach, expect, it, vi, onTestFinished } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { openDashboard, closeDashboards } from "../../src/server/dashboard.js";
import { httpFixture } from "../support/http-server.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Connection } from "../../src/client.js";
import { startServer } from "../../src/server/index.js";

afterEach(closeDashboards);

it("uses another port when the configured dashboard port is occupied", async () => {
  const f = await fixture();
  const other = await startServer(f.store, f.service, { port: 0 });
  try {
    f.store.mutate(f.service.researchId, "dashboard_port", (m) => {
      m.research.config.effective.dashboard_port = Number(
        new URL(other.address).port,
      );
    });
    const dashboard = await openDashboard(f.store.path, f.connection);
    expect(dashboard.address).not.toBe(other.address);
    expect((await fetch(dashboard.address + "/api/meta")).status).toBe(200);
    await closeDashboards();
    expect((await fetch(other.address + "/api/meta")).status).toBe(200);
  } finally {
    await other.close();
  }
});

async function fixture() {
  const stopped = vi.fn();
  const f = await httpFixture("dashboard", undefined, {
    apiOnly: true,
    onStop: stopped,
  });
  const start = await processIdentity(process.pid);
  f.store.mutate(f.service.researchId, "owner_ready", (m) => {
    m.research.supervisor_url = f.server.address;
    m.research.supervisor_pid = process.pid;
    m.research.supervisor_start_identity = start;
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
  const headers = { Authorization: "Bearer " + dashboard.token };
  expect(dashboard.address).not.toBe(f.server.address);
  expect((await openDashboard(f.store.path, f.connection)).address).toBe(
    dashboard.address,
  );
  expect((await fetch(dashboard.address + "/agents")).status).toBe(200);
  expect((await fetch(dashboard.address + "/api/snapshot")).status).toBe(403);
  expect(
    (await fetch(dashboard.address + "/api/snapshot", { headers: f.headers }))
      .status,
  ).toBe(403);
  expect(
    (await fetch(dashboard.address + "/api/snapshot", { headers })).status,
  ).toBe(200);
  expect(
    (
      await fetch(dashboard.address + "/api/snapshot", {
        headers: { ...headers, Origin: "https://evil.example" },
      })
    ).status,
  ).toBe(403);
  const pause = { command: "pause", request_id: "pause-from-dashboard" };
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: { Cookie: "evoresearch_fake=wrong" },
        body: JSON.stringify(pause),
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers: { ...headers, Origin: dashboard.address },
        body: JSON.stringify(pause),
      })
    ).status,
  ).toBe(200);
  expect(f.service.research().pause_reason).toBe("user");
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers,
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

it("invalidates its URL token and session bearer when the frontend closes", async () => {
  const f = await fixture();
  const first = await openDashboard(f.store.path, f.connection);
  const oldToken = first.token;
  await closeDashboards();
  const second = await openDashboard(f.store.path, f.connection);
  expect(second.token).not.toBe(oldToken);
  expect(
    (
      await fetch(second.address + "/api/snapshot", {
        headers: { Authorization: "Bearer " + oldToken },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(second.address + "/api/snapshot", {
        headers: { Authorization: "Bearer " + second.token },
      })
    ).status,
  ).toBe(200);
});

it("streams SSE and closes the frontend when its Supervisor process exits", async () => {
  const f = await fixture();
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await once(owner, "spawn");
  onTestFinished(() => {
    owner.kill();
  });
  const start = await processIdentity(owner.pid!);
  f.store.mutate(f.service.researchId, "detached_owner", (m) => {
    m.research.supervisor_pid = owner.pid!;
    m.research.supervisor_start_identity = start;
  });
  const dashboard = await openDashboard(f.store.path, {
    ...f.connection,
    research: f.service.research(),
  });
  const controller = new AbortController();
  const response = await fetch(dashboard.address + "/api/events", {
    headers: { Authorization: "Bearer " + dashboard.token },
    signal: controller.signal,
  });
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    ": connected",
  );
  controller.abort();
  const exited = once(owner, "exit");
  owner.kill();
  await exited;
  await vi.waitFor(
    async () => {
      await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
    },
    { timeout: 3000 },
  );
});

it("rejects a stale live attachment before returning a dashboard URL", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
    m.research.supervisor_url = null;
    m.research.supervisor_pid = null;
    m.research.supervisor_start_identity = null;
  });
  await expect(openDashboard(f.store.path, f.connection)).rejects.toThrow(
    "Run /evoresearch attach again",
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
  const headers = { Authorization: "Bearer " + dashboard.token };
  const meta = await (await fetch(dashboard.address + "/api/meta")).json();
  expect(meta.read_only).toBe(true);
  expect(
    (
      await fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "resume", request_id: "no-resume" }),
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(dashboard.address + "/api/snapshot", { headers })).status,
  ).toBe(200);
  await closeDashboards();
  await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
});

it("keeps a read-only dashboard until this Pi explicitly closes it", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
  });
  const dashboard = await openDashboard(f.store.path, {
    ...f.connection,
    readOnly: true,
  });
  const repeated = await openDashboard(f.store.path, {
    ...f.connection,
    readOnly: true,
  });
  expect(repeated).toEqual(dashboard);
  expect(
    (
      await fetch(dashboard.address + "/api/snapshot", {
        headers: { Authorization: "Bearer " + dashboard.token },
      })
    ).status,
  ).toBe(200);
  await closeDashboards();
  await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
});

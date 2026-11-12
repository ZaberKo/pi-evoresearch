import { useTestHttps } from "../support/https.js";
import { mergeConfig } from "../../src/config/index.js";
import { afterEach, expect, it, vi, onTestFinished } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { resolve } from "node:path";
import { openDashboard, closeDashboards } from "../../src/server/dashboard.js";
import { httpFixture } from "../support/http-server.js";
import { processIdentity } from "../../src/process/identity.js";
import type { Connection } from "../../src/client.js";
import { startServer } from "../../src/server/index.js";
import { researchError } from "../../src/research-error.js";

useTestHttps();

afterEach(closeDashboards);

it("uses another port when the configured dashboard port is occupied", async () => {
  const f = await fixture();
  const other = await startServer(f.store, f.service, { port: 0 });
  try {
    const port = Number(new URL(other.address).port);
    f.dashboardConfig.port = port;
    const dashboard = await openDashboard(f.store.path, f.connection, {
      dashboardConfig: f.dashboardConfig,
    });
    expect(dashboard.address).not.toBe(other.address);
    expect((await fetch(dashboard.address + "/api/meta")).status).toBe(200);
    expect(
      (await (await fetch(dashboard.address + "/api/meta")).json()).dashboard
        .configured_port,
    ).toBe(port);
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
    m.research.config.effective.dashboard.port = 0;
  });
  const connection: Connection = {
    research: f.service.research(),
    address: f.server.address,
    token: f.token,
  };
  return {
    ...f,
    connection,
    stopped,
    dashboardConfig: mergeConfig({ dashboard: { port: 0 } }).effective
      .dashboard,
  };
}

it.each([false, true])(
  "keeps dashboard inspection and recovery available after Researcher process failure (alreadyOpen=%s)",
  async (alreadyOpen) => {
    const f = await fixture();
    const open = () =>
      openDashboard(f.store.path, f.connection, {
        webDirectory: f.web,
        dashboardConfig: f.dashboardConfig,
      });
    const previous = alreadyOpen ? await open() : undefined;
    f.store.mutate(f.service.researchId, "researcher_failed", (m) => {
      f.service.lifecycle.researcherFailed(
        m,
        researchError("researcher", "run", "Researcher process failed"),
      );
    });
    const dashboard = await open();
    if (previous) expect(dashboard).toEqual(previous);
    const headers = {
      "X-Evoresearch-Token": dashboard.token,
      "Content-Type": "application/json",
    };
    expect((await fetch(dashboard.address + "/agents")).status).toBe(200);
    const snapshot = await (
      await fetch(dashboard.address + "/api/snapshot", { headers })
    ).json();
    expect(snapshot.research).toMatchObject({
      status: "paused",
      pause_reason: "researcher_error",
      researcher_status: "failed",
    });
    const post = (command: string, args = {}) =>
      fetch(dashboard.address + "/api/commands", {
        method: "POST",
        headers,
        body: JSON.stringify({ command, request_id: command, ...args }),
      });
    const message = await post("message", { text: "Continue", mode: "steer" });
    expect(message.status).toBe(400);
    expect(await message.json()).toMatchObject({
      code: "researcher_unavailable",
      error: expect.stringContaining("/evoresearch resume"),
    });
    expect(f.store.messages(f.service.researchId)).toEqual([]);
    expect((await post("resume")).status).toBe(200);
    expect(f.service.research()).toMatchObject({
      status: "running",
      researcher_status: "starting",
    });
    await closeDashboards();
  },
);

it.each([false, true])(
  "uses attachment Dashboard settings without changing the research snapshot (readOnly=%s)",
  async (readOnly) => {
    const f = await fixture();
    if (readOnly)
      f.store.mutate(f.service.researchId, "research_stopped", (m) => {
        m.research.status = "stopped";
      });
    const saved = f.service.research();
    const tls = {
      cert_path: resolve("tests/fixtures/dashboard-test-cert.pem"),
      key_path: resolve("tests/fixtures/dashboard-test-key.pem"),
    };
    f.dashboardConfig = { host: "0.0.0.0", port: 0, tls, basic_auth: null };
    const dashboard = await openDashboard(
      f.store.path,
      {
        ...f.connection,
        readOnly,
      },
      { dashboardConfig: f.dashboardConfig },
    );
    const meta = await (await fetch(dashboard.address + "/api/meta")).json();
    expect(meta.dashboard).toMatchObject({
      bind_host: "0.0.0.0",
      configured_port: 0,
      address: dashboard.address,
      tls: "configured",
    });
    // Trust only the newly configured certificate, not the automatic certificate.
    const status = await new Promise<number>((resolveStatus, reject) => {
      httpsGet(
        dashboard.address + "/api/meta",
        { ca: readFileSync(tls.cert_path) },
        (response) => {
          response.resume();
          resolveStatus(response.statusCode!);
        },
      ).on("error", reject);
    });
    expect(status).toBe(200);
    expect(f.service.research()).toEqual(saved);
  },
);

it("reuses the listener and applies new attachment settings only after closing it", async () => {
  const f = await fixture();
  const saved = f.service.research();
  const first = await openDashboard(f.store.path, f.connection, {
    dashboardConfig: f.dashboardConfig,
  });
  const nextSettings = { ...f.dashboardConfig, host: "0.0.0.0" };
  expect(
    await openDashboard(f.store.path, f.connection, {
      dashboardConfig: nextSettings,
    }),
  ).toEqual(first);
  expect(
    (await (await fetch(first.address + "/api/meta")).json()).dashboard
      .bind_host,
  ).toBe("127.0.0.1");
  await closeDashboards();
  const next = await openDashboard(f.store.path, f.connection, {
    dashboardConfig: nextSettings,
  });
  expect(next.token).not.toBe(first.token);
  expect(
    (await (await fetch(next.address + "/api/meta")).json()).dashboard
      .bind_host,
  ).toBe("0.0.0.0");
  expect(f.service.research()).toEqual(saved);
});

it("opens a separate frontend on demand, proxies authenticated commands, and releases only its own listener", async () => {
  const f = await fixture();
  expect((await fetch(f.server.address + "/agents")).status).toBe(404);
  const dashboard = await openDashboard(f.store.path, f.connection, {
    webDirectory: f.web,
    dashboardConfig: f.dashboardConfig,
  });
  const headers = { "X-Evoresearch-Token": dashboard.token };
  expect(dashboard.address).not.toBe(f.server.address);
  expect(
    (
      await openDashboard(f.store.path, f.connection, {
        dashboardConfig: f.dashboardConfig,
      })
    ).address,
  ).toBe(dashboard.address);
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
  const first = await openDashboard(f.store.path, f.connection, {
    dashboardConfig: f.dashboardConfig,
  });
  const oldToken = first.token;
  await closeDashboards();
  const second = await openDashboard(f.store.path, f.connection, {
    dashboardConfig: f.dashboardConfig,
  });
  expect(second.token).not.toBe(oldToken);
  expect(
    (
      await fetch(second.address + "/api/snapshot", {
        headers: { "X-Evoresearch-Token": oldToken },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(second.address + "/api/snapshot", {
        headers: { "X-Evoresearch-Token": second.token },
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
  const dashboard = await openDashboard(
    f.store.path,
    {
      ...f.connection,
      research: f.service.research(),
    },
    { dashboardConfig: f.dashboardConfig },
  );
  const controller = new AbortController();
  const response = await fetch(dashboard.address + "/api/events", {
    headers: { "X-Evoresearch-Token": dashboard.token },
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
  await expect(
    openDashboard(f.store.path, f.connection, {
      dashboardConfig: f.dashboardConfig,
    }),
  ).rejects.toThrow("Run /evoresearch attach again");
});

it("can explicitly reopen a stopped research read-only and closes it on frontend shutdown", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  const dashboard = await openDashboard(
    f.store.path,
    {
      ...f.connection,
      readOnly: true,
    },
    { dashboardConfig: f.dashboardConfig },
  );
  const headers = { "X-Evoresearch-Token": dashboard.token };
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
  const dashboard = await openDashboard(
    f.store.path,
    {
      ...f.connection,
      readOnly: true,
    },
    { dashboardConfig: f.dashboardConfig },
  );
  const repeated = await openDashboard(
    f.store.path,
    {
      ...f.connection,
      readOnly: true,
    },
    { dashboardConfig: f.dashboardConfig },
  );
  expect(repeated).toEqual(dashboard);
  expect(
    (
      await fetch(dashboard.address + "/api/snapshot", {
        headers: { "X-Evoresearch-Token": dashboard.token },
      })
    ).status,
  ).toBe(200);
  await closeDashboards();
  await expect(fetch(dashboard.address + "/api/meta")).rejects.toThrow();
});

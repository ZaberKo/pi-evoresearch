import { useTestHttps } from "../support/https.js";
import { expect, it, vi } from "vitest";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { connect as connectTcp } from "node:net";
import { readFileSync } from "node:fs";
import { dashboardUrl } from "../../src/client.js";
import { mergeConfig } from "../../src/config/index.js";
import { startServer } from "../../src/server/index.js";
import { resolve } from "node:path";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { httpFixture as fixture } from "../support/http-server.js";
useTestHttps();

const tls = {
  cert_path: resolve("tests/fixtures/dashboard-test-cert.pem"),
  key_path: resolve("tests/fixtures/dashboard-test-key.pem"),
};
function trustedStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    httpsGet(
      url,
      {
        ca: readFileSync(tls.cert_path),
        headers,
      },
      (response) => {
        response.resume();
        resolveStatus(response.statusCode ?? 0);
      },
    ).on("error", reject);
  });
}

it("closes an incomplete TLS handshake without waiting for the peer", async () => {
  const f = await fixture();
  const url = new URL(f.server.address);
  const socket = connectTcp(Number(url.port), "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    await Promise.race([
      f.server.close(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("TLS shutdown hung")), 1000),
      ),
    ]);
  } finally {
    socket.destroy();
  }
});

it("closes control admission as soon as stop is accepted", async () => {
  const stopped = vi.fn();
  const f = await fixture("stopadmission", undefined, {
    onStop: stopped,
    apiOnly: true,
  });
  f.store.mutate(f.service.researchId, "researcher_idle", (m) => {
    m.research.researcher_status = "idle";
  });
  const post = (token: string, command: string, args = {}) =>
    fetch(f.server.address + "/api/commands", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ request_id: command, command, ...args }),
    });
  expect((await post(f.token, "stop")).status).toBe(200);
  expect(stopped).toHaveBeenCalledOnce();
  // Admission closes immediately, before final session writes update SQLite.
  expect(f.store.getResearch(f.service.researchId).researcher_status).toBe(
    "idle",
  );
  expect(
    (await post(f.token, "message", { text: "Do more work", mode: "queue" }))
      .status,
  ).toBe(403);
  expect((await post(f.token, "pause")).status).toBe(403);
  expect((await post(f.token, "stop")).status).toBe(403);
  expect(stopped).toHaveBeenCalledOnce();
  expect(f.store.messages(f.service.researchId)).toHaveLength(0);
  expect(
    await (await fetch(f.server.address + "/api/meta")).json(),
  ).toMatchObject({ read_only: true });
});

it("rejects requests to an old live API after the research is restarted", async () => {
  const f = await fixture("instanceguard", undefined, { apiOnly: true });
  f.store.mutate(f.service.researchId, "new_instance", (m) => {
    m.research.supervisor_instance_id = "next-instance";
  });
  const response = await fetch(f.server.address + "/api/commands", {
    method: "POST",
    headers: f.headers,
    body: JSON.stringify({ command: "pause", request_id: "stale-pause" }),
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("instance changed"),
  });
  expect(f.service.research().status).toBe("running");
});

it("returns file-based current detail while keeping review history in the database", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "worker", (m) =>
    f.store.saveWorker(m, {
      worker_id: "worker",
      research_id: f.service.researchId,
      parent_worker_id: null,
      parent_commit: m.research.baseline.commit,
      status: "reviewing",
      description: "Explore the assigned research direction",
      assignment: {
        file_path: resolve(f.root, "evo-worker", "assignment.md"),
        content: "# Review fixture",
      },
      worktree_path: f.root,
      branch: "evo-worker",
      experiment_path: resolve(f.root, "evo-worker"),
      created_at: 1,
      finished_at: null,
      final_commit: null,

      report: null,
      result: null,
      session: null,
      researcher_session_snapshot: null,

      last_error: null,
    }),
  );
  const add = (i: number) =>
    f.store.mutate(f.service.researchId, "review", (m) =>
      f.store.saveReview(m, {
        status: "completed",
        finished_at: i + 1,
        last_error: null,
        review_id: "review-" + i,

        reviewer_id: "reviewer-test",
        decision: "approved",
        research_id: f.service.researchId,
        worker_id: "worker",
        reviewed_commit: "a".repeat(40),
        feedback: "Repair " + i,
        session: null,
        created_at: i,
      }),
    );
  for (let i = 0; i < 35; i++) add(i);
  const url = f.server.address + "/api/workers/worker";
  const response = await fetch(url, { headers: f.headers });
  expect(response.status).toBe(200);
  const first = await response.json();
  expect(first.assignment).toBe(resolve(f.root, "evo-worker", "assignment.md"));
  expect(first).not.toHaveProperty("reviews");
  expect(first.runs).toEqual([]);
  expect(first).not.toHaveProperty("next_cursor");
  expect(JSON.stringify(first)).not.toContain("# Review fixture");
  add(35);
  expect(f.store.reviews(f.service.researchId, "worker")).toHaveLength(36);
  expect(
    (await fetch(url + "?cursor=old", { headers: f.headers })).status,
  ).toBe(400);
  expect((await fetch(url + "?as_of=1", { headers: f.headers })).status).toBe(
    400,
  );
});

it("reports the invalid dashboard field instead of replacing it with a default", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "test_binding", (m) => {
    m.research.config.effective.dashboard.port = -1;
  });
  await expect(startServer(f.store, f.service)).rejects.toThrow(
    "dashboard.port must be an integer",
  );
});

it("uses the configured IP and port, preserves origin checks, and serves page routes", async () => {
  const f = await fixture();
  for (const route of [
    "/agents",
    "/population?worker=example",
    "/results",
    "/activity",
    "/settings",
  ])
    expect(await (await fetch(f.server.address + route)).text()).toContain(
      "<h1>Research</h1>",
    );
  expect(
    (await (await fetch(f.server.address + "/api/meta")).json()).dashboard,
  ).toEqual({
    bind_host: "127.0.0.1",
    configured_port: 0,
    address: f.server.address,
    tls: "self-signed",
    basic_auth: false,
  });
  f.store.mutate(f.service.researchId, "test_binding", (m) => {
    m.research.config.effective.dashboard.port = Number(
      new URL(f.server.address).port,
    );
  });
  await expect(startServer(f.store, f.service)).rejects.toMatchObject({
    code: "EADDRINUSE",
  });
  f.store.mutate(f.service.researchId, "test_binding", (m) => {
    m.research.config.effective.dashboard.host = "0.0.0.0";
    m.research.config.effective.dashboard.port = 0;
  });
  const automatic = await startServer(f.store, f.service);
  expect(automatic.address).toMatch(/^https:\/\//);
  await automatic.close();
  f.store.mutate(f.service.researchId, "test_tls", (m) => {
    m.research.config.effective.dashboard.tls = tls;
  });
  const server = await startServer(f.store, f.service);
  try {
    expect(server.server.address()).toMatchObject({ address: "0.0.0.0" });
    expect(server.address).toMatch(/^https:\/\//);
    expect(
      await trustedStatus(server.address + "/api/meta", {
        Origin: server.address,
      }),
    ).toBe(200);
    expect(
      await trustedStatus(server.address + "/api/meta", {
        Origin: "https://foreign.example",
      }),
    ).toBe(403);
  } finally {
    await server.close();
  }
});

it.each(["127.0.0.2", "::1", "::"])(
  "connects the host client to %s",
  async (ip) => {
    const f = await fixture();
    f.store.mutate(f.service.researchId, "test_binding", (m) => {
      m.research.config.effective.dashboard.host = ip;
      if (ip === "::") m.research.config.effective.dashboard.tls = tls;
    });
    const server = await startServer(f.store, f.service);
    try {
      const connection = {
        address: server.address,
        research: f.service.research(),
        token: server.browserToken!,
      };
      expect(dashboardUrl(connection)).toContain(server.address);
      if (ip === "::")
        expect(await trustedStatus(server.address + "/api/meta")).toBe(200);
      else
        expect(
          (
            await (
              await fetch(server.address + "/api/snapshot", {
                headers: { "X-Evoresearch-Token": server.browserToken! },
              })
            ).json()
          ).research.research_id,
        ).toBe(f.service.researchId);
    } finally {
      await server.close();
    }
  },
);

it("preserves metric and schema fields whose names resemble internal credentials", async () => {
  const f = await fixture();
  const metrics = {
    primary: { runner_token: 0.75 },
    auxiliary: { details: { runner_token: "measured observation" } },
  };
  f.store.mutate(f.service.researchId, "worker_changed", (m) => {
    m.research.baseline.result = { ...metrics, selected_runs: [1] };
    m.research.research_specification.content = JSON.stringify(
      researchSpecDocument({ runner_token: "min" }, ["details"]),
    );
    f.store.saveWorker(m, {
      worker_id: "worker",
      research_id: f.service.researchId,
      parent_worker_id: null,
      parent_commit: m.research.baseline.commit,
      status: "completed",
      description: "Explore the assigned research direction",
      assignment: {
        file_path: resolve(resolve(f.root, "evo-worker"), "assignment.md"),
        content: "Measure a field named runner_token",
      },
      worktree_path: f.root,
      branch: "evo-worker",
      experiment_path: resolve(f.root, "evo-worker"),
      created_at: 1,
      finished_at: 2,

      final_commit: m.research.baseline.commit,
      report: { file_path: "evo-worker/report.md", content: "" },
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
      result: metrics ? { ...metrics, selected_runs: [1] } : null,
    });
  });
  for (const route of ["/api/snapshot", "/api/workers/worker"]) {
    const response = await fetch(f.server.address + route, {
      headers: f.headers,
    });
    expect(response.status).toBe(200);
    const value = await response.json();
    const worker = route === "/api/snapshot" ? value.workers[0] : value;
    expect(worker).not.toHaveProperty("runner_token");
    expect({
      primary: worker.result.primary,
      auxiliary: worker.result.auxiliary,
    }).toEqual(metrics);
    if (route === "/api/snapshot") {
      expect(value.research.baseline.result).toEqual({
        ...metrics,
        selected_runs: [1],
      });
      expect(
        value.task.spec.metrics_schema.properties.primary.properties
          .runner_token,
      ).toEqual({ type: "number" });
    }
  }
});

it("limits manual compaction to Researcher", async () => {
  const f = await fixture();
  const send = (target: string) =>
    fetch(f.server.address + "/api/commands", {
      method: "POST",
      headers: f.headers,
      body: JSON.stringify({
        command: "compact",
        target,
        request_id: "compact-" + target,
      }),
    });
  expect((await send("worker-id")).status).toBe(400);
  expect((await send("researcher")).status).toBe(200);
});

it("makes an already open server read-only after the Researcher is stopped", async () => {
  const f = await fixture();
  f.store.mutate(f.service.researchId, "supervisor_closed", (m) => {
    m.research.status = "stopped";
    m.research.researcher_status = "stopped";
  });
  const stopped = f.service.research();
  const meta = await (await fetch(f.server.address + "/api/meta")).json();
  expect(meta.read_only).toBe(true);
  for (const command of ["compact", "message", "pause", "resume"]) {
    const response = await fetch(f.server.address + "/api/commands", {
      method: "POST",
      headers: f.headers,
      body: JSON.stringify({
        command,
        request_id: "stopped-" + command,
        text: "Do not enqueue this message",
        mode: "queue",
      }),
    });
    expect(response.status).toBe(403);
  }
  expect(f.service.research()).toEqual(stopped);
  expect(f.store.pending(f.service.researchId, "researcher")).toEqual([]);
  expect(
    (await fetch(f.server.address + "/api/snapshot", { headers: f.headers }))
      .status,
  ).toBe(200);
});

it("serves ordinary no-Origin requests and blocks foreign origins and unauthenticated access", async () => {
  const { server, headers } = await fixture();
  expect((await fetch(server.address + "/")).status).toBe(200);
  expect((await fetch(server.address + "/api/snapshot")).status).toBe(403);
  expect(
    (await fetch(server.address + "/api/snapshot", { headers })).status,
  ).toBe(200);
  expect(
    (
      await fetch(server.address + "/api/snapshot", {
        headers: { ...headers, Origin: "https://evil.example" },
      })
    ).status,
  ).toBe(403);
});

it.each([undefined, false, true])(
  "checks the browser Host and port only in strict mode (%s), including with configured TLS",
  async (strict_host_check) => {
    const { server, headers } = await fixture(undefined, undefined, {
      dashboardConfig: mergeConfig({
        dashboard: { port: 0, tls, strict_host_check },
      }).effective.dashboard,
    });
    const listener = new URL(server.address);
    const forwardedPort = listener.port === "41233" ? "41234" : "41233";
    const snapshotStatus = (
      host: string,
      requestHeaders: Record<string, string>,
    ) =>
      trustedStatus(server.address + "/api/snapshot", {
        Host: host,
        Origin: "https://" + host,
        ...requestHeaders,
      });

    expect(await snapshotStatus(listener.host, headers)).toBe(200);
    const tunnelHost = listener.hostname + ":" + forwardedPort;
    expect(await snapshotStatus(tunnelHost, headers)).toBe(
      strict_host_check ? 403 : 200,
    );
    expect(await snapshotStatus("localhost:" + listener.port, headers)).toBe(
      strict_host_check ? 403 : 200,
    );
    expect(await snapshotStatus(tunnelHost, {})).toBe(403);
    expect(
      await snapshotStatus(tunnelHost, { ...headers, Origin: server.address }),
    ).toBe(403);
  },
);

it("still checks Host on the internal API when browser Host checking is off", async () => {
  const { server, headers } = await fixture(undefined, undefined, {
    apiOnly: true,
  });
  const url = server.address + "/api/snapshot";
  expect((await fetch(url, { headers })).status).toBe(200);
  const status = await new Promise<number | undefined>(
    (resolveStatus, reject) => {
      httpGet(
        url,
        { headers: { ...headers, Host: "foreign.example" } },
        (response) => {
          response.resume();
          resolveStatus(response.statusCode);
        },
      ).on("error", reject);
    },
  );
  expect(status).toBe(403);
});

it("uses per-listener bearer tokens and never authenticates a cookie", async () => {
  const a = await fixture("researcha"),
    b = await fixture("researchb");
  expect(a.token).not.toBe(b.token);
  expect(
    (
      await fetch(a.server.address + "/api/snapshot", {
        headers: { Cookie: "evoresearch_researcha=" + a.token },
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(a.server.address + "/api/snapshot", { headers: b.headers }))
      .status,
  ).toBe(403);
  const command = {
    method: "POST",
    headers: { ...a.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ command: "pause", request_id: "pause" }),
  };
  expect(
    (await fetch(a.server.address + "/api/commands", command)).status,
  ).toBe(200);
});

it.each(["failed", "stopped", "starting", "api_error"] as const)(
  "does not leave a compact command waiting for an unavailable Researcher (%s)",
  async (status) => {
    const f = await fixture();
    f.store.mutate(f.service.researchId, "unavailable", (m) => {
      m.research.researcher_status = status;
    });
    const response = await fetch(f.server.address + "/api/commands", {
      method: "POST",
      headers: f.headers,
      body: JSON.stringify({
        command: "compact",
        request_id: "unavailable-compact",
      }),
    });
    expect(response.ok).toBe(false);
    expect(f.store.pending(f.service.researchId, "researcher")).toEqual([]);
  },
);

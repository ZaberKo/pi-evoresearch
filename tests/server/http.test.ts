import { expect, it, vi } from "vitest";
import { get as httpGet } from "node:http";
import { dashboardUrl, snapshot as clientSnapshot } from "../../src/client.js";
import { startServer } from "../../src/server/index.js";
import { resolve } from "node:path";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { httpFixture as fixture } from "../support/http-server.js";

it("rejects another attached client's input as soon as stop is accepted", async () => {
  const stopped = vi.fn();
  const f = await fixture("stopadmission", undefined, { onStop: stopped });
  f.store.mutate(f.service.researchId, "researcher_ready", (m) => {
    m.research.researcher_status = "ready";
  });
  const second = f.store.issueToken(f.service.researchId, "admin");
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
    "ready",
  );
  expect(
    (await post(second, "message", { text: "Do more work", mode: "queue" }))
      .status,
  ).toBe(403);
  expect((await post(second, "pause")).status).toBe(403);
  expect(f.store.messages(f.service.researchId)).toHaveLength(0);
  expect(
    await (await fetch(f.server.address + "/api/meta")).json(),
  ).toMatchObject({ read_only: true });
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
      candidate_commit: null,
      report: null,
      result: null,
      session: null,
      researcher_session_snapshot: null,
      runner_token: "private",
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
        run_boundary: 0,
        reviewer_id: "reviewer-test",
        decision: "approved",
        research_id: f.service.researchId,
        worker_id: "worker",
        candidate_commit: "a".repeat(40),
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
  expect(first).not.toHaveProperty("runs");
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
    m.research.config.effective.dashboard_port = -1;
  });
  await expect(startServer(f.store, f.service)).rejects.toThrow(
    "dashboard_port must be an integer",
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
    bind_ip: "127.0.0.1",
    configured_port: 0,
    address: f.server.address,
  });
  f.store.mutate(f.service.researchId, "test_binding", (m) => {
    m.research.config.effective.dashboard_port = Number(
      new URL(f.server.address).port,
    );
  });
  await expect(startServer(f.store, f.service)).rejects.toMatchObject({
    code: "EADDRINUSE",
  });
  f.store.mutate(f.service.researchId, "test_binding", (m) => {
    m.research.config.effective.dashboard_ip = "0.0.0.0";
    m.research.config.effective.dashboard_port = 0;
  });
  const server = await startServer(f.store, f.service);
  try {
    expect(server.server.address()).toMatchObject({ address: "0.0.0.0" });
    expect(
      (
        await fetch(server.address + "/api/meta", {
          headers: { Origin: server.address },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(server.address + "/api/meta", {
          headers: { Origin: "https://foreign.example" },
        })
      ).status,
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
      m.research.config.effective.dashboard_ip = ip;
    });
    const server = await startServer(f.store, f.service);
    try {
      const connection = {
        address: server.address,
        research: f.service.research(),
        token: f.store.issueToken(f.service.researchId, "admin"),
      };
      expect(dashboardUrl(connection)).toContain(server.address);
      expect((await clientSnapshot(connection)).research.research_id).toBe(
        f.service.researchId,
      );
    } finally {
      await server.close();
    }
  },
);

it("redacts Worker credentials without deleting same-named metrics or schema fields", async () => {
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
      candidate_commit: m.research.baseline.commit,
      report: { file_path: "evo-worker/report.md", content: "" },
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
      runner_token: "PRIVATE-WORKER-CREDENTIAL",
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
    expect(JSON.stringify(value)).not.toContain("PRIVATE-WORKER-CREDENTIAL");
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
  const hostStatus = await new Promise<number | undefined>(
    (resolve, reject) => {
      httpGet(
        server.address + "/api/snapshot",
        { headers: { ...headers, Host: "evil.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      ).on("error", reject);
    },
  );
  expect(hostStatus).toBe(403);
});

it("uses per-research cookies and requires an Origin for cookie mutations", async () => {
  const a = await fixture("researcha"),
    b = await fixture("researchb");
  const login = async (f: typeof a) => {
    const r = await fetch(f.server.address + "/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: f.token }),
    });
    expect(r.status).toBe(200);
    return r.headers.get("set-cookie")!.split(";")[0]!;
  };
  const ca = await login(a),
    cb = await login(b);
  expect(ca.split("=")[0]).not.toBe(cb.split("=")[0]);
  const cookie = ca + "; " + cb;
  expect(
    (
      await fetch(a.server.address + "/api/snapshot", {
        headers: { Cookie: cookie },
      })
    ).status,
  ).toBe(200);
  const command = {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ command: "pause", request_id: "pause" }),
  };
  expect(
    (await fetch(a.server.address + "/api/commands", command)).status,
  ).toBe(403);
  expect(
    (
      await fetch(a.server.address + "/api/commands", {
        ...command,
        headers: { ...command.headers, Origin: a.server.address },
      })
    ).status,
  ).toBe(200);
});

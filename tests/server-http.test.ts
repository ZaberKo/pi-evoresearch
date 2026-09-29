import {
  dashboardUrl,
  snapshot as clientSnapshot,
  releaseHistoryViewerPort,
} from "../src/client.js";
import { fork, type ChildProcess } from "node:child_process";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { usageScopeType } from "../src/pi/usage.js";
import { reference } from "../src/pi/context.js";
import {
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import {
  researchFixtureDocuments,
  researchSpecDocument,
} from "../src/dev/fixture-spec.js";
import { baselineFixture } from "./helpers/baseline.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";
import { ResearchService } from "../src/supervisor/service.js";
import { startServer } from "../src/server/index.js";
import {
  openHistoryViewer,
  closeHistoryViewers,
  closeHistoryViewer,
  projectResearches,
} from "../src/server/history-viewer.js";
import { git } from "../src/git.js";
import { mergeConfig } from "../src/config/index.js";
import type {
  Research,
  TaskSpec,
  TaskLimits,
  Worker,
  Review,
} from "../src/protocol/index.js";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function fixture(
  name = "researchone",
  getSession?: (target: string) => AgentSession | undefined,
) {
  const root = mkdtempSync(join(tmpdir(), "evo-http-")),
    store = new Store(join(root, "state.db"));
  const web = join(root, "web");
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<h1>Research</h1>");
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const task = {
    repo: root,
    primary: [{ key: "loss", direction: "min", description: "" }],
    limits,
  } as TaskSpec;
  const research: Research = {
    baseline: baselineFixture(root),
    research_id: name,
    directory: root,
    ...researchFixtureDocuments(task),
    config: mergeConfig({ dashboard_port: 0 }),
    status: "running",
    pause_reason: null,
    created_at: 1,
    state_version: 0,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    api_address: null,
    instance_id: "instance",
    process_id: null,
    process_start_identity: null,
    last_error: null,
  };
  store.createResearch(research);
  const service = new ResearchService(store, name),
    server = await startServer(store, service, {
      webDirectory: web,
      getSession,
    });
  cleanups.push(async () => {
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const token = store.issueToken(name, "admin");
  return {
    root,
    store,
    service,
    server,
    token,
    headers: { Authorization: "Bearer " + token },
  };
}
describe("real local HTTP boundary", () => {
  it("serves volatile selected-session status without writing state or leaking into history", async () => {
    const manager = SessionManager.inMemory();
    const session = {
      sessionManager: manager,
      model: { provider: "zai", id: "glm", name: "GLM", contextWindow: 100000 },
      thinkingLevel: "max",
      isCompacting: true,
    } as unknown as AgentSession;
    const f = await fixture("livestatus", (target) =>
      target === "researcher" ? session : undefined,
    );
    const get = (query = "") =>
      fetch(f.server.address + "/api/session-status" + query, {
        headers: f.headers,
      });
    const seq = f.store.snapshot(f.service.researchId).as_of_seq;
    expect(await (await get()).json()).toMatchObject({
      compacting: true,
      display: {
        model_name: "GLM",
        thinking_level: "max",
        response_speed: null,
      },
    });
    expect(f.store.snapshot(f.service.researchId).as_of_seq).toBe(seq);
    expect(await (await get("?target=missing")).json()).toBeNull();
    expect((await get("?as_of=1")).status).toBe(400);
    f.store.mutate(f.service.researchId, "test_stop", (m) => {
      m.research.researcher_status = "stopped";
    });
    expect(await (await get()).json()).toBeNull();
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
  it("releases a saved viewer's fixed port before opening the next server", async () => {
    const f = await fixture();
    const viewer = await openHistoryViewer(
      join(f.root, "state.db"),
      f.service.researchId,
    );
    const port = Number(new URL(viewer.address).port);
    await closeHistoryViewer(join(f.root, "state.db"), f.service.researchId);
    const next = await startServer(f.store, f.service, { port });
    await next.close();
  });

  it("reclaims a configured port from another frontend's saved viewer", async () => {
    const f = await fixture();
    const port = Number(new URL(f.server.address).port);
    await f.server.close();
    f.store.mutate(f.service.researchId, "test_stopped", (m) => {
      m.research.config.effective.dashboard_port = port;
      m.research.researcher_status = "stopped";
    });
    const child = fork(
      resolve("tests/fixtures/history-viewer.mjs"),
      [f.store.path, f.service.researchId],
      { silent: true },
    );
    const opened = (process: ChildProcess) =>
      new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Saved viewer did not open")),
          5000,
        );
        process.once("message", (message) => {
          clearTimeout(timeout);
          const result = message as { address?: string; error?: string };
          if (result.address) resolve(result.address);
          else reject(new Error(result.error));
        });
      });
    try {
      expect(await opened(child)).toBe(f.server.address);
      await releaseHistoryViewerPort(f.store, f.service.research());
      const next = await startServer(f.store, f.service);
      try {
        expect(next.address).toBe(f.server.address);
        // A stopping/live Supervisor has no viewer-release capability.
        expect(
          (
            await fetch(next.address + "/api/release-viewer", {
              method: "POST",
              headers: f.headers,
            })
          ).status,
        ).toBe(403);
        const reopening = opened(child);
        child.send("open");
        const fallback = await reopening;
        expect(fallback).not.toBe(next.address);
        expect((await fetch(fallback + "/api/meta")).status).toBe(200);
      } finally {
        await next.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) =>
          child.once("exit", () => resolve()),
        );
        child.kill("SIGTERM");
        await exited;
      }
    }
  }, 15000);

  it("serves saved conversations after stopping without starting a Supervisor or accepting commands", async () => {
    const f = await fixture();
    await git(f.root, ["init", "--quiet"]);
    expect(
      (await projectResearches(join(f.root, "state.db"), f.root)).map(
        (r) => r.research_id,
      ),
    ).toEqual([f.service.researchId]);
    const path = join(f.root, "saved-session.jsonl");
    const history =
      JSON.stringify({
        type: "message",
        id: "saved",
        parentId: null,
        message: { role: "user", content: "Saved research conversation" },
      }) + "\n";
    writeFileSync(path, history);
    f.store.watermark(
      f.service.researchId,
      "researcher",
      1,
      path,
      Buffer.byteLength(history),
    );
    const before = f.store.getResearch(f.service.researchId);
    const viewer = await openHistoryViewer(
      join(f.root, "state.db"),
      f.service.researchId,
    );
    try {
      expect(viewer.readOnly).toBe(true);
      const headers = { Authorization: "Bearer " + viewer.token };
      const meta = await (await fetch(viewer.address + "/api/meta")).json();
      expect(meta.read_only).toBe(true);
      const snapshot = await (
        await fetch(viewer.address + "/api/snapshot", { headers })
      ).json();
      expect(snapshot.research.research_id).toBe(f.service.researchId);
      const log = await (
        await fetch(
          viewer.address + "/api/session-log?target=researcher&view=history",
          { headers },
        )
      ).json();
      expect(JSON.stringify(log)).toContain("Saved research conversation");
      const response = await fetch(viewer.address + "/api/commands", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          command: "resume",
          request_id: "forbidden-resume",
        }),
      });
      expect(response.status).toBe(403);
      expect(f.store.getResearch(f.service.researchId)).toEqual(before);
      expect(
        (
          await openHistoryViewer(
            join(f.root, "state.db"),
            f.service.researchId,
          )
        ).address,
      ).toBe(viewer.address);
    } finally {
      await closeHistoryViewers();
    }
  });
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

  it("paginates complete native history and uses Pi compaction semantics for retained context", async () => {
    const f = await fixture();
    const path = join(f.root, "researcher.jsonl");
    const entries = [
      {
        type: "custom",
        id: "system",
        parentId: null,
        customType: "evoresearch.system_prompt",
        data: "BASE SYSTEM",
      },
      ...Array.from({ length: 205 }, (_, i) => ({
        type: "message",
        id: "m" + i,
        parentId: i ? "m" + (i - 1) : "system",
        message: {
          role: "user",
          content: "ENTRY " + i + " " + "x".repeat(6000),
        },
      })),
      {
        type: "compaction",
        id: "compact",
        parentId: "m204",
        firstKeptEntryId: "m204",
        summary: "PROTECTED SUMMARY",
        tokensBefore: 1000,
      },
      {
        type: "model_change",
        id: "model",
        parentId: "compact",
        provider: "saved",
        modelId: "selected-model",
      },
      {
        type: "custom",
        id: "display",
        parentId: "model",
        customType: "evoresearch.session_display",
        data: {
          model: "saved/selected-model",
          model_name: "Selected Model",
          contextWindow: 100000,
        },
      },
    ];
    const text = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(path, text);
    f.store.watermark(
      f.service.researchId,
      "researcher",
      1,
      path,
      Buffer.byteLength(text),
    );
    appendFileSync(
      path,
      JSON.stringify({
        type: "message",
        id: "future",
        parentId: "display",
        message: { role: "user", content: "FUTURE SECRET" },
      }) + "\n",
    );
    appendFileSync(
      path,
      JSON.stringify({
        type: "model_change",
        id: "future-model",
        parentId: "future",
        provider: "future",
        modelId: "hidden-model",
      }) + "\n",
    );
    const get = async (query = "") =>
      (
        await fetch(f.server.address + "/api/session-log?as_of=1" + query, {
          headers: f.headers,
        })
      ).json();
    const page = await get();
    expect(page.total).toBe(209);
    expect(page.model).toBe("saved/selected-model");
    expect(page.display.model_name).toBe("Selected Model");
    expect(page.display.thinking_level).toBe("off");
    expect(page.display.context_usage.percent).toBeNull();
    expect(page.entries).toHaveLength(100);
    expect(page.system_prompt).toBe("BASE SYSTEM");
    expect(await get()).toEqual(page);
    const older = await get("&before=" + page.next_before);
    const first = await get("&before=" + older.next_before);
    expect(older.model).toBe(page.model);
    expect(first.model).toBe(page.model);
    expect(older.display).toEqual(page.display);
    expect(first.display).toEqual(page.display);
    expect(
      [...first.entries, ...older.entries, ...page.entries].map((e) => e.id),
    ).toEqual(entries.map((e) => e.id));
    expect(JSON.stringify(page)).not.toContain("FUTURE SECRET");
    const context = await get("&view=context");
    expect(context.model).toBe(page.model);
    expect(context.display).toEqual(page.display);
    expect(context.entries.map((e: { id: string }) => e.id)).toEqual([
      "compact",
      "m204",
    ]);
    expect(
      (
        await fetch(f.server.address + "/api/session-log?before=-1", {
          headers: f.headers,
        })
      ).status,
    ).toBe(400);
    // Re-reading must observe file changes and reject truncation.
    writeFileSync(path, text.replace("BASE SYSTEM", "EDIT SYSTEM"));
    expect((await get()).system_prompt).toBe("EDIT SYSTEM");
    writeFileSync(path, "");
    expect(await get()).toMatchObject({
      error: "Recorded session has been truncated",
    });
  });

  it("reads the selected branch's system prompt even when another branch has newer metadata", async () => {
    const f = await fixture();
    const manager = SessionManager.create(f.root, join(f.root, "sessions"));
    const root = manager.appendMessage({
      role: "user",
      content: "Start",
      timestamp: Date.now(),
    });
    manager.appendCustomEntry("evoresearch.system_prompt", "SELECTED SYSTEM");
    const keep = manager.appendMessage(fauxAssistantMessage("SELECTED REPLY"));
    manager.appendCompaction("SELECTED SUMMARY", keep, 100);
    const saved = reference(manager);
    manager.branch(root);
    manager.appendCustomEntry(
      "evoresearch.system_prompt",
      "OTHER BRANCH SYSTEM",
    );
    manager.appendMessage(fauxAssistantMessage("OTHER BRANCH REPLY"));
    f.store.mutate(f.service.researchId, "session_updated", (m) => {
      m.research.researcher_session = saved;
      f.store.watermark(
        f.service.researchId,
        "researcher",
        m.research.state_version + 1,
        saved.file_path,
        Buffer.byteLength(readFileSync(saved.file_path)),
      );
    });
    const response = await fetch(
      f.server.address + "/api/session-log?view=context",
      { headers: f.headers },
    );
    expect(response.ok).toBe(true);
    const page = await response.json();
    expect(page.system_prompt).toBe("SELECTED SYSTEM");
    expect(JSON.stringify(page.entries)).toContain("SELECTED SUMMARY");
    expect(JSON.stringify(page.entries)).not.toContain("OTHER BRANCH");
  });

  it.each([false, true])(
    "opens each review round without later records (reused=%s)",
    async (reuse) => {
      const f = await fixture();
      const worker = {
        worker_id: "worker",
        parent_worker_id: null,
        created_at: 1,
        finished_at: null,
        research_id: f.service.researchId,
        status: "reviewing",
        session: null,
      } as Worker;
      f.store.mutate(f.service.researchId, "worker_changed", (m) =>
        f.store.saveWorker(m, worker),
      );
      const sessions: string[] = [];
      let fullText = "";
      for (const name of ["first", "second"]) {
        const path = join(f.root, (reuse ? "shared" : name) + ".jsonl");
        sessions.push(path);
        const text =
          JSON.stringify({
            type: "message",
            id: name,
            parentId: null,
            message: { role: "user", content: name + " REVIEW" },
          }) + "\n";
        fullText = reuse ? fullText + text : text;
        writeFileSync(path, fullText);
        f.store.mutate(f.service.researchId, "review_changed", (m) => {
          f.store.saveReview(m, {
            status: "completed",
            finished_at: Date.now(),
            last_error: null,
            review_id: name,
            reviewer_id: "reviewer-test",
            decision: "approved" as const,
            research_id: f.service.researchId,
            worker_id: "worker",
            session: {
              file_path: path,
              leaf_id: name,
              session_id: name,
              branch_hash: "0".repeat(64),
            },
          } as Review);
          f.store.watermark(
            f.service.researchId,
            "reviewer:worker",
            m.research.state_version + 1,
            path,
            Buffer.byteLength(fullText),
          );
        });
      }
      const get = async (target: string, asOf?: number) =>
        fetch(
          f.server.address +
            "/api/session-log?target=" +
            encodeURIComponent(target) +
            (asOf ? "&as_of=" + asOf : ""),
          { headers: f.headers },
        );
      expect(await (await get("review:first")).text()).toContain(
        "first REVIEW",
      );
      expect(await (await get("review:first")).text()).not.toContain(
        "second REVIEW",
      );
      expect(await (await get("reviewer:worker")).text()).toContain(
        "second REVIEW",
      );
      expect((await get("review:second", 2)).status).toBe(404);
      expect((await get("reviewer:other")).status).toBe(404);
    },
  );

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
  it("reads session bytes and configuration only as recorded at the requested historical point", async () => {
    const { root, store, service, server, headers } = await fixture();
    const file = join(root, "session.jsonl"),
      old =
        JSON.stringify({
          id: "past",
          parentId: null,
          type: "message",
          message: { role: "user", content: "PAST" },
        }) + "\n";
    writeFileSync(file, old);
    store.watermark(
      service.researchId,
      "researcher",
      1,
      file,
      Buffer.byteLength(old),
    );
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: "FUTURE" },
      }) + "\n",
    );
    store.mutate(service.researchId, "config_changed", (m) => {
      m.research.config.effective.llm.max_concurrent_requests = 99;
    });
    const session = await (
      await fetch(server.address + "/api/session-log?as_of=1", { headers })
    ).text();
    expect(session).toContain("PAST");
    expect(session).not.toContain("FUTURE");
    const config = await (
      await fetch(server.address + "/api/config?as_of=1", { headers })
    ).json();
    expect(config.effective.llm.max_concurrent_requests).toBe(4);
    expect(
      (await fetch(server.address + "/api/snapshot?as_of=0", { headers }))
        .status,
    ).toBe(400);
  });
  it("rejects static asset symlinks that escape the built web directory", async () => {
    const { root, server } = await fixture();
    writeFileSync(join(root, "secret.js"), "secret");
    symlinkSync(join(root, "secret.js"), join(root, "web", "escape.js"));
    expect((await fetch(server.address + "/escape.js")).status).toBe(403);
  });
  it("streams lightweight research changes and independent LLM occupancy", async () => {
    const { store, service, server, headers } = await fixture();
    const controller = new AbortController();
    const response = await fetch(server.address + "/api/events?after=0", {
      headers,
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    let text = "";
    store.db
      .prepare(
        "INSERT INTO requests(id,research_id,owner_pid,owner_start,source,state,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        "request",
        service.researchId,
        process.pid,
        "start",
        "researcher",
        "active",
        Date.now(),
      );
    service.message("New event", "queue", "event");
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      while (!text.includes('"active":1') || !text.includes("id: 2\n")) {
        const value = await reader.read();
        if (value.done) break;
        text += new TextDecoder().decode(value.value);
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    expect(text).toContain("id: 1");
    expect(text).toContain("id: 2");
    expect(text).toContain("event: change");
    expect(text).toContain(
      JSON.stringify({ research_id: service.researchId, seq: 2 }),
    );
    expect(text).not.toContain("New event");
    expect(text).not.toContain('"effects"');
    expect(text).toContain("event: runtime");
    expect(text).toContain('"active":1');
  });
  it("coalesces a backlog into its latest sequence and resumes from Last-Event-ID", async () => {
    const { store, service, server, headers } = await fixture();
    for (let i = 0; i < 540; i++)
      service.message("Replay event " + i, "queue", "replay-" + i);
    const latest = service.research().state_version;
    const readChanges = async (
      after: number,
      target: number,
      update?: () => void,
    ) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const seen: { research_id: string; seq: number }[] = [];
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await fetch(server.address + "/api/events?after=0", {
          headers: { ...headers, "Last-Event-ID": String(after) },
          signal: controller.signal,
        });
        reader = response.body!.getReader();
        update?.();
        let buffered = "";
        while (!seen.some((value) => value.seq >= target)) {
          const result = await reader.read();
          if (result.done) break;
          buffered += new TextDecoder().decode(result.value);
          let end: number;
          while ((end = buffered.indexOf("\n\n")) >= 0) {
            const frame = buffered.slice(0, end);
            buffered = buffered.slice(end + 2);
            if (!frame.includes("event: change\n")) continue;
            const value = JSON.parse(/^data: (.+)$/m.exec(frame)![1]!);
            expect(frame).toContain("id: " + value.seq + "\n");
            seen.push(value);
          }
        }
        return seen;
      } finally {
        clearTimeout(timer);
        controller.abort();
        await reader?.cancel().catch(() => {});
      }
    };
    expect(await readChanges(2, latest)).toEqual([
      { research_id: service.researchId, seq: latest },
    ]);
    expect(
      await readChanges(latest, latest + 1, () => {
        service.message("After reconnect", "queue", "after-reconnect");
      }),
    ).toEqual([{ research_id: service.researchId, seq: latest + 1 }]);

    // Notifications do not replace the persisted events or historical snapshots.
    const historical = await (
      await fetch(server.address + "/api/snapshot?as_of=" + latest, { headers })
    ).json();
    const current = await (
      await fetch(server.address + "/api/snapshot", { headers })
    ).json();
    expect(historical.messages).toHaveLength(540);
    expect(current.messages).toHaveLength(541);
    expect(store.events(service.researchId, latest)).toHaveLength(1);
  });
  it("rejects malformed and future notification cursors", async () => {
    const { server, headers } = await fixture();
    for (const after of ["-1", "2", "0.5", "invalid"]) {
      expect(
        (
          await fetch(server.address + "/api/events?after=" + after, {
            headers,
          })
        ).status,
      ).toBe(400);
    }
  });
});

it("selects an old execution log without exposing another Worker or a future run", async () => {
  const { root, store, service, server, headers } = await fixture();
  const worker = {
    worker_id: "worker-a",
    research_id: service.researchId,
    parent_worker_id: null,
    status: "evaluating",
    created_at: 1,
    finished_at: null,
  } as import("../src/protocol/index.js").Worker;
  store.mutate(service.researchId, "worker_changed", (m) =>
    store.saveWorker(m, worker),
  );
  const add = (
    evaluation_id: string,
    worker_id: string,
    run_number: number,
    text: string,
  ) => {
    const path = join(root, evaluation_id + ".log");
    writeFileSync(path, text);
    const evaluation = {
      evaluation_id,
      research_id: service.researchId,
      worker_id,
      run_number,
      log_path: path,
      status: "succeeded",
      created_at: run_number,
    } as import("../src/protocol/index.js").Evaluation;
    store.mutate(service.researchId, "evaluation_changed", (m) => {
      store.saveEvaluation(m, evaluation);
      store.watermark(
        service.researchId,
        "log:" + evaluation_id,
        m.research.state_version + 1,
        path,
        Buffer.byteLength(text),
      );
    });
    return service.research().state_version;
  };
  const first = add("first", "worker-a", 1, "FIRST RUN");
  const second = add("second", "worker-a", 2, "SECOND RUN");
  store.mutate(service.researchId, "worker_changed", (m) =>
    store.saveWorker(m, { ...worker, worker_id: "worker-b" }),
  );
  add("foreign", "worker-b", 1, "ANOTHER WORKER");
  appendFileSync(join(root, "first.log"), " FUTURE APPEND");
  const read = async (query: string) =>
    fetch(server.address + "/api/artifact?worker=worker-a&kind=log&" + query, {
      headers,
    });
  expect(
    await (await read("evaluation_id=first&as_of=" + second)).json(),
  ).toEqual({ text: "FIRST RUN" });
  expect(await (await read("as_of=" + second)).json()).toEqual({
    text: "SECOND RUN",
  });
  expect((await read("evaluation_id=second&as_of=" + first)).status).toBe(404);
  expect((await read("evaluation_id=foreign")).status).toBe(404);
  expect((await read("evaluation_id=missing")).status).toBe(404);
  writeFileSync(join(root, "first.log"), "CUT");
  const truncated = await read("evaluation_id=first&as_of=" + second);
  expect(truncated.status).toBe(400);
  expect(await truncated.json()).toMatchObject({
    error: "Recorded execution log has been truncated",
  });
});

it("restores total tokens across Researcher refresh sessions without counting experiment logs", async () => {
  const f = await fixture();
  for (let i = 0; i < 2; i++) {
    const manager = SessionManager.create(f.root, join(f.root, "sessions"));
    manager.appendCustomEntry(usageScopeType, {
      session_id: manager.getSessionId(),
    });
    manager.appendMessage({
      ...fauxAssistantMessage("Reply"),
      usage: {
        input: 10,
        output: 5,
        cacheRead: 20,
        cacheWrite: 0,
        totalTokens: 35,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    f.store.mutate(f.service.researchId, "session_updated", (m) => {
      f.store.watermark(
        f.service.researchId,
        "researcher",
        m.research.state_version + 1,
        manager.getSessionFile()!,
        0,
      );
    });
  }
  f.store.mutate(f.service.researchId, "evaluation_changed", (m) => {
    f.store.watermark(
      f.service.researchId,
      "log:eval",
      m.research.state_version + 1,
      join(f.root, "execution.log"),
      0,
    );
  });
  const read = async (suffix = "") =>
    (
      await fetch(f.server.address + "/api/snapshot" + suffix, {
        headers: f.headers,
      })
    ).json();
  expect((await read()).usage).toMatchObject({
    total_tokens: 70,
    cache_hit_rate: 2 / 3,
    incomplete: false,
  });
  expect((await read("?as_of=1")).usage).toBeNull();
  f.store.mutate(f.service.researchId, "research_stopped", (m) => {
    m.research.researcher_status = "stopped";
  });
  expect((await read()).usage.total_tokens).toBe(70);
});

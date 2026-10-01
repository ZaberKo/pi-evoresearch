import { ResearchUsageReader } from "./research-usage.js";
import { readArtifact } from "./artifacts.js";
import { serveAsset } from "./assets.js";
import { proxyApi } from "./proxy.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { sessionDisplay } from "../pi/session-display.js";
import type { RemoteSession } from "../runner/process-session.js";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { parseConfig } from "../config/index.js";
import { isResearchStopped } from "../domain/research.js";
import { parseTaskText } from "../task/index.js";
import { readSessionLog } from "./session-log.js";
import { dashboardTls } from "./tls.js";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { realpath } from "node:fs/promises";
import type { Store } from "../store/index.js";
import type { ResearchService } from "../supervisor/service.js";
import { Queries, publicWorker } from "../store/queries.js";
import { fail, errorMessage, id } from "../util.js";
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    size += part.length;
    if (size > 1024 * 1024) fail("Request is too large");
    parts.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value))
      fail("Expected JSON object");
    return value;
  } catch {
    fail("Invalid JSON body");
  }
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}
export async function startServer(
  store: Store,
  service: ResearchService,
  options: {
    port?: number;
    ip?: string;
    webDirectory?: string;
    devOrigin?: string | string[];
    readOnly?: boolean;
    getSession?: (target: string) => AgentSession | undefined;
    getSessions?: () => AgentSession[];
    getRemoteSession?: (target: string) => RemoteSession | undefined;
    onStop?: () => void;
    isStopping?: () => boolean;
    apiOnly?: boolean;
    apiProxy?: string;
    apiProxyToken?: string;
  } = {},
) {
  const researchId = service.researchId;
  const instance = service.research().supervisor_instance_id;
  const config = service.research().config.effective;
  const bindIp = options.ip ?? config.dashboard_ip;
  const bindPort = options.port ?? config.dashboard_port;
  parseConfig({ dashboard_ip: bindIp, dashboard_port: bindPort });
  if (options.apiProxy && !options.apiProxyToken)
    fail("Dashboard proxy token is required");
  const tlsOptions = options.apiOnly
    ? undefined
    : await dashboardTls(config.dashboard_tls);
  const scheme = tlsOptions ? "https" : "http";
  const browserToken = options.apiOnly ? undefined : id() + id() + id();
  const viewerToken =
    options.apiOnly && options.readOnly ? id() + id() + id() : undefined;
  const hostAt = (ip: string, port: number) =>
    new URL(`${scheme}://${isIP(ip) === 6 ? `[${ip}]` : ip}:${port}`).host;
  const allowedHosts = new Set<string>();
  const queries = new Queries(store, researchId);
  const usageReader = new ResearchUsageReader();
  const readUsage = () =>
    usageReader.read(
      store.researchSessionPaths(researchId),
      options.getSessions?.().map((session) => session.sessionManager),
    );
  let stopping = false;
  const readOnly = () =>
    stopping ||
    Boolean(options.isStopping?.()) ||
    Boolean(options.readOnly) ||
    isResearchStopped(service.research());
  let address = "";
  const sockets = new Set<ServerResponse>();
  const connections = new Set<Socket>();
  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const code = (error as { code?: string }).code;
      json(res, code === "forbidden" ? 403 : code === "not_found" ? 404 : 400, {
        error: errorMessage(error),
        code: code ?? "invalid_request",
      });
    });
  };
  const server = tlsOptions
    ? createHttpsServer(tlsOptions, handleRequest)
    : createHttpServer(handleRequest);
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", address || `${scheme}://127.0.0.1`);
    const origin = req.headers.origin;
    const devOrigins = Array.isArray(options.devOrigin)
      ? options.devOrigin
      : options.devOrigin
        ? [options.devOrigin]
        : [];
    const developmentOrigin =
      origin !== undefined && devOrigins.includes(origin);
    const requestHost = req.headers.host ?? new URL(address).host;
    if (!allowedHosts.has(requestHost))
      fail("Unexpected Host header", "forbidden");
    if (origin && origin !== `${scheme}://${requestHost}` && !developmentOrigin)
      fail("Origin is not allowed: " + origin, "forbidden");
    if (service.research().supervisor_instance_id !== instance)
      fail(
        "Research instance changed. Attach again to inspect it.",
        "forbidden",
      );
    if (developmentOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin!);
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Methods": "GET,POST",
        "Access-Control-Allow-Headers": "Content-Type,Authorization",
      });
      res.end();
      return;
    }
    if (url.pathname === "/api/meta") {
      json(res, 200, {
        research_id: researchId,
        supervisor_instance_id: instance,
        protocol_version: 1,
        first_seq: 1,
        read_only: readOnly(),
        dashboard: { bind_ip: bindIp, configured_port: bindPort, address },
      });
      return;
    }
    const token = req.headers.authorization?.replace(/^Bearer\s+/, "");
    if (url.pathname.startsWith("/api/")) {
      const authorized = options.apiOnly
        ? options.readOnly
          ? Boolean(token && token === viewerToken)
          : (() => {
              const cap = token ? store.capability(token) : undefined;
              return cap?.research_id === researchId && cap.role === "admin";
            })()
        : Boolean(token && token === browserToken);
      if (!authorized) fail("Authentication required", "forbidden");
      if (options.apiProxy) {
        if (req.method === "POST" && readOnly())
          fail("This research is open for read-only inspection.", "forbidden");
        sockets.add(res);
        res.once("close", () => sockets.delete(res));
        await proxyApi(req, res, options.apiProxy, options.apiProxyToken!);
        return;
      }
      const seq = url.searchParams.has("as_of")
        ? Number(url.searchParams.get("as_of"))
        : undefined;
      if (req.method === "GET" && url.pathname === "/api/snapshot") {
        const snapshot = store.snapshot(researchId, seq);
        json(res, 200, {
          ...snapshot,
          usage: seq === undefined ? await readUsage() : null,
          workers: snapshot.workers.map(publicWorker),
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        let lastRuntime = "";
        let after = Number(
          req.headers["last-event-id"] ?? url.searchParams.get("after") ?? "0",
        );
        if (
          !Number.isSafeInteger(after) ||
          after < 0 ||
          after > service.research().state_version
        )
          fail("Invalid event cursor");
        let closed = false;
        const timers: ReturnType<typeof setInterval>[] = [];
        const cleanup = () => {
          closed = true;
          for (const timer of timers) clearInterval(timer);
          sockets.delete(res);
        };
        const finish = () => {
          cleanup();
          if (!res.writableEnded && !res.destroyed) res.end();
        };
        const write = (chunk: string) => {
          if (closed || res.writableEnded || res.destroyed) return false;
          const ready = res.write(chunk);
          if (!ready) finish();
          return ready;
        };
        res.on("close", cleanup);
        res.on("error", () => {
          cleanup();
          res.destroy();
        });
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        sockets.add(res);
        write(": connected\n\n");
        const push = () => {
          if (closed) return;
          // The dashboard fetches a snapshot, so a batch needs only its latest
          // sequence. Full events stay in SQLite for historical queries.
          const seq = service.research().state_version;
          if (seq <= after) return;
          if (
            write(
              "id: " +
                seq +
                "\nevent: change\ndata: " +
                JSON.stringify({ research_id: researchId, seq }) +
                "\n\n",
            )
          )
            after = seq;
        };
        let readingRuntime = false;
        const runtime = async () => {
          if (closed || readingRuntime) return;
          readingRuntime = true;
          try {
            const research = service.research();
            const counts = store.requestCounts(researchId);
            const llm = {
              active: counts.find((row) => row.status === "active")?.n ?? 0,
              queued: counts.find((row) => row.status === "queued")?.n ?? 0,
              limit: research.config.effective.llm.max_concurrent_requests,
            };
            const data = JSON.stringify({
              research_id: researchId,
              llm,
              evaluation_queue: store.evaluationQueue(researchId),
              usage: await readUsage(),
            });
            if (data !== lastRuntime) {
              lastRuntime = data;
              write("event: runtime\ndata: " + data + "\n\n");
            }
          } catch {
            finish();
          } finally {
            readingRuntime = false;
          }
        };
        push();
        void runtime();
        if (!closed) {
          timers.push(
            setInterval(() => {
              try {
                push();
              } catch {
                finish();
              }
            }, 200),
            setInterval(() => void runtime(), 1000),
            setInterval(() => write(": heartbeat\n\n"), 15000),
          );
        }
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/workers/")) {
        if (url.searchParams.has("as_of") || url.searchParams.has("cursor"))
          fail(
            "Worker detail is current-only and has no pagination; use the historical snapshot/artifact endpoints for archived evidence.",
          );
        json(
          res,
          200,
          await queries.get(
            decodeURIComponent(url.pathname.slice("/api/workers/".length)),
          ),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/config") {
        json(res, 200, store.snapshot(researchId, seq).research.config);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/session-status") {
        if (url.searchParams.has("as_of"))
          fail("Live session status has no historical view");
        const target = url.searchParams.get("target") ?? "researcher";
        const remote = readOnly()
          ? undefined
          : options.getRemoteSession?.(target);
        const session = readOnly() ? undefined : options.getSession?.(target);
        json(
          res,
          200,
          remote
            ? remote.status()
            : session
              ? {
                  display: sessionDisplay(session),
                  compacting: session.isCompacting,
                }
              : null,
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/session-live") {
        if (url.searchParams.has("as_of"))
          fail("Live session events have no historical view");
        const after = url.searchParams.has("after")
          ? Number(url.searchParams.get("after"))
          : undefined;
        if (after !== undefined && (!Number.isSafeInteger(after) || after < 0))
          fail("Invalid session event cursor");
        const session = readOnly()
          ? undefined
          : options.getRemoteSession?.(
              url.searchParams.get("target") ?? "researcher",
            );
        json(
          res,
          200,
          session
            ? await session.read(
                after,
                url.searchParams.get("epoch") ?? undefined,
              )
            : { live: false, epoch: "", sequence: 0, events: [] },
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/session-log") {
        json(
          res,
          200,
          await readSessionLog(store, researchId, {
            target: url.searchParams.get("target") ?? "researcher",
            seq,
            view: url.searchParams.get("view") ?? "history",
            before: url.searchParams.get("before"),
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/artifact") {
        const text = await readArtifact(store, researchId, {
          workerId: url.searchParams.get("worker") ?? "",
          seq,
          kind: url.searchParams.get("kind"),
          evaluationId: url.searchParams.get("evaluation_id"),
        });
        json(res, 200, { text });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/commands") {
        const input = await body(req);
        if (
          typeof input.request_id !== "string" ||
          !input.request_id.trim() ||
          input.request_id.length > 200
        )
          fail("request_id is required");
        if (readOnly())
          fail(
            "This research is open for read-only inspection. Use /evoresearch start to load saved progress.",
            "forbidden",
          );
        let result: { seq: number } | undefined;
        if (input.command === "stop") {
          if (!options.onStop)
            fail("This server cannot stop the research", "forbidden");
          // Close admission before replying, while roles save final records.
          stopping = true;
          options.onStop();
          json(res, 200, { commit_seq: service.research().state_version });
          return;
        } else if (input.command === "pause")
          result = service.pause("user", input.request_id);
        else if (input.command === "resume") {
          let task;
          if (input.task !== undefined) {
            const t = input.task as {
              raw?: unknown;
              path?: unknown;
              spec?: unknown;
            };
            if (
              !t ||
              typeof t.raw !== "string" ||
              typeof t.path !== "string" ||
              typeof t.spec !== "string"
            )
              fail(
                "resume task requires Markdown raw, its path and Research spec JSON.",
              );
            task = parseTaskText(t.raw, t.path, t.spec);
            task.repo = await realpath(task.repo);
            if (readOnly())
              fail(
                "This research stopped while validating the task. Start a new research to continue.",
                "forbidden",
              );
          }
          result = service.resume(input.request_id, task);
        } else if (input.command === "message") {
          if (
            typeof input.text !== "string" ||
            !["queue", "steer"].includes(String(input.mode))
          )
            fail("text and queue/steer mode required");
          result = service.message(
            input.text,
            input.mode as "queue" | "steer",
            input.request_id,
          );
        } else if (input.command === "compact") {
          if (
            input.instructions !== undefined &&
            typeof input.instructions !== "string"
          )
            fail("Compact instructions must be text");
          const target =
            typeof input.target === "string" ? input.target : "researcher";
          if (target !== "researcher")
            fail("Only Researcher can be compacted manually");
          if (
            !["idle", "running"].includes(service.research().researcher_status)
          )
            fail(
              "Researcher must be running or idle before compacting",
              "conflict",
            );
          store.enqueue(
            researchId,
            target,
            "compact",
            { instructions: input.instructions ?? null },
            input.request_id,
          );
          result = { seq: service.research().state_version };
        } else fail("Unknown command");
        json(res, 200, { commit_seq: result.seq });
        return;
      }
      fail("Unknown API route", "not_found");
    }
    if (options.apiOnly) fail("Unknown API route", "not_found");
    if (req.method !== "GET") fail("Unsupported method");
    await serveAsset(url.pathname, res, options.webDirectory);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindIp, () => resolve());
  });
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("No server address");
  const wildcard = bindIp === "0.0.0.0" || bindIp === "::";
  const advertisedIp =
    bindIp === "0.0.0.0" ? "127.0.0.1" : bindIp === "::" ? "::1" : bindIp;
  allowedHosts.add(hostAt(bindIp, bound.port));
  allowedHosts.add(hostAt(advertisedIp, bound.port));
  if (wildcard) {
    for (const records of Object.values(networkInterfaces()))
      for (const iface of records ?? [])
        if (bindIp === "::" || iface.family === "IPv4")
          allowedHosts.add(hostAt(iface.address, bound.port));
  }
  address = scheme + "://" + hostAt(advertisedIp, bound.port);
  let closing: Promise<void> | undefined;
  return {
    address,
    browserToken,
    viewerToken,
    server,
    close() {
      return (closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        for (const response of sockets) response.end();
        server.closeAllConnections();
        // closeAllConnections only sees established HTTP requests. A peer can
        // leave a raw TCP socket waiting for the TLS handshake indefinitely.
        for (const socket of connections) socket.destroy();
      }));
    },
  };
}

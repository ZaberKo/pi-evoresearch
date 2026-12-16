import { browserAuthentication } from "./browser-auth.js";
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
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "../domain/research.js";
import {
  PROTOCOL_VERSION,
  type DashboardConfig,
  type ResearchUsage,
  type SnapshotUnchanged,
} from "../protocol/index.js";
import { parseTaskText, researchTask } from "../task/index.js";
import { SessionLogReader } from "./session-log.js";
import { ResearchTimeline } from "./timeline.js";
import { dashboardTls } from "./tls.js";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import type { Store } from "../store/index.js";
import type { ResearchService } from "../supervisor/service.js";
import { Queries, publicWorker } from "../store/queries.js";
import { PopulationReader } from "../store/population.js";
import { fail, errorMessage, id } from "../util.js";
const HTTP_ERROR_STATUS = new Map([
  ["forbidden", 403],
  ["not_found", 404],
  ["bad_gateway", 502],
]);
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
    dashboardConfig?: DashboardConfig;
    port?: number;
    host?: string;
    webDirectory?: string;
    devOrigin?: string | string[];
    readOnly?: boolean;
    getSession?: (target: string) => AgentSession | undefined;
    getSessions?: () => AgentSession[];
    getRemoteSession?: (target: string) => RemoteSession | undefined;
    compact?: (id: string, instructions?: string) => Promise<void>;
    onStop?: () => void;
    isStopping?: () => boolean;
    apiOnly?: boolean;
    apiProxy?: string;
    apiProxyToken?: string;
  } = {},
) {
  const researchId = service.researchId;
  const instance = service.research().supervisor_instance_id;
  const config = structuredClone(
    options.dashboardConfig ?? {
      ...service.research().config.effective.dashboard,
      basic_auth: null,
    },
  );
  const bindHost = options.host ?? config.host;
  const bindPort = options.port ?? config.port;
  parseConfig({ dashboard: { ...config, host: bindHost, port: bindPort } });
  if (options.apiProxy && !options.apiProxyToken)
    fail("Dashboard proxy token is required");
  const tlsOptions = options.apiOnly
    ? undefined
    : await dashboardTls(config.tls, bindHost);
  const scheme = tlsOptions ? "https" : "http";
  const browserAuth = browserAuthentication(
    options.apiOnly ? null : config.basic_auth,
  );
  const browserToken = options.apiOnly ? undefined : id() + id() + id();
  const viewerToken =
    options.apiOnly && options.readOnly ? id() + id() + id() : undefined;
  const hostAt = (host: string, port: number) =>
    new URL(`${scheme}://${isIP(host) === 6 ? `[${host}]` : host}:${port}`)
      .host;
  // The internal API always validates its own listener address.
  const allowedHosts =
    options.apiOnly || config.strict_host_check ? new Set<string>() : null;
  const population = new PopulationReader(store, researchId);
  const queries = new Queries(store, researchId, population);
  const usageReader = new ResearchUsageReader();
  const sessionLogs = new SessionLogReader(store, researchId, population);
  const timeline = new ResearchTimeline(store, population, usageReader);
  // Share overlapping live reads only. Files can grow without a new event.
  const pendingUsage = new Map<number, Promise<ResearchUsage>>();
  const readUsage = (seq: number) => {
    const pending = pendingUsage.get(seq);
    if (pending) return pending;
    const result = usageReader
      .read(
        store.researchSessionPaths(researchId),
        options.getSessions?.().map((session) => session.sessionManager),
      )
      .finally(() => pendingUsage.delete(seq));
    pendingUsage.set(seq, result);
    return result;
  };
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
      json(res, HTTP_ERROR_STATUS.get(code ?? "") ?? 400, {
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
    if (allowedHosts && !allowedHosts.has(requestHost))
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
        "Access-Control-Allow-Headers":
          "Content-Type,Authorization,X-Evoresearch-Token",
      });
      res.end();
      return;
    }
    if (!options.apiOnly && !browserAuth.requireBasic(req, res)) return;
    if (url.pathname === "/api/meta") {
      const authorized =
        browserToken && req.headers["x-evoresearch-token"] === browserToken;
      json(res, 200, {
        research_id: researchId,
        supervisor_instance_id: instance,
        protocol_version: PROTOCOL_VERSION,
        read_only: readOnly(),
        timeline: authorized ? timeline.segments() : undefined,
        prior: authorized ? await timeline.prior(researchId) : undefined,
        dashboard: {
          bind_host: bindHost,
          configured_port: options.dashboardConfig ? config.port : bindPort,
          address,
          basic_auth: !options.apiOnly && browserAuth.enabled,
          tls: options.apiOnly
            ? null
            : config.tls
              ? "configured"
              : "self-signed",
        },
      });
      return;
    }
    const rawToken = options.apiOnly
      ? req.headers.authorization?.replace(/^Bearer\s+/, "")
      : req.headers["x-evoresearch-token"];
    const token = typeof rawToken === "string" ? rawToken : undefined;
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
      const replayTimeline =
        req.method === "GET" &&
        url.searchParams.get("timeline") === "1" &&
        ["/api/snapshot", "/api/session-log", "/api/artifact"].includes(
          url.pathname,
        );
      // Recorded frames can be read here even when the running Supervisor uses
      // an older API. Live snapshots, events and commands keep their proxy path.
      if (options.apiProxy && !replayTimeline) {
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
      const historyFrame = () => timeline.frame(seq, replayTimeline);
      if (req.method === "GET" && url.pathname === "/api/snapshot") {
        const frame = historyFrame();
        const source = frame.population;
        const ifSeq = Number(url.searchParams.get("if_seq"));
        if (
          frame.seq === undefined &&
          ifSeq > 0 &&
          ifSeq === service.research().state_version
        ) {
          const [prior, usage] = await Promise.all([
            timeline.prior(researchId),
            readUsage(ifSeq),
          ]);
          // Usage may span a commit. Sample the live counters at the version we return.
          const { seq, ...runtime } = store.runtimeStatus(researchId);
          if (seq === ifSeq) {
            json(res, 200, {
              unchanged: true,
              research_id: researchId,
              as_of_seq: seq,
              ...runtime,
              prior,
              usage,
            } satisfies SnapshotUnchanged);
            return;
          }
        }
        const snapshot = source.localSnapshot(frame.seq);
        sessionLogs.rememberSnapshot(snapshot);
        const inherited =
          url.searchParams.get("include_inherited") !== "0" &&
          source.ancestorIds().length
            ? source.inherited()
            : undefined;
        const finalStoppedFrame =
          frame.seq !== undefined &&
          isResearchStopped(snapshot.research) &&
          frame.seq === store.getResearch(source.researchId).state_version;
        // The final stopped frame and later forks carry the same saved usage.
        const [prior, usage] = await Promise.all([
          timeline.prior(source.researchId),
          frame.seq === undefined
            ? readUsage(snapshot.as_of_seq)
            : finalStoppedFrame
              ? usageReader.read(store.researchSessionPaths(source.researchId))
              : usageReader.readHistory(
                  store.researchSessionReferences(source.researchId, frame.seq),
                  snapshot.timing.recorded_at,
                ),
        ]);
        json(res, 200, {
          ...snapshot,
          prior,
          timeline_event: frame.event,
          usage,
          workers: snapshot.workers.map(publicWorker),
          ...(inherited && {
            inherited: {
              ...inherited,
              workers: inherited.workers.map(publicWorker),
            },
          }),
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
        let blocked = false;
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
          if (closed || blocked || res.writableEnded || res.destroyed)
            return false;
          // A false return still accepts this chunk. Coalesce updates until drain.
          blocked = !res.write(chunk);
          return true;
        };
        res.on("drain", () => {
          blocked = false;
        });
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
          if (closed || blocked) return;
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
          if (closed || blocked || readingRuntime) return;
          readingRuntime = true;
          try {
            const seq = after;
            const usage = await readUsage(seq);
            const status = store.runtimeStatus(researchId);
            // A usage read may span a session publication or stop. Let the
            // next tick sample both the usage and event version again.
            if (status.seq !== seq) return;
            const data = JSON.stringify({
              research_id: researchId,
              ...status,
              usage,
            });
            if (
              data !== lastRuntime &&
              write("event: runtime\ndata: " + data + "\n\n")
            ) {
              lastRuntime = data;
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
                url.searchParams.get("view") === "full",
              )
            : { live: false, epoch: "", sequence: 0, events: [] },
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/session-log") {
        const frame = historyFrame();
        json(
          res,
          200,
          await sessionLogs.read(
            {
              target: url.searchParams.get("target") ?? "researcher",
              seq: frame.seq,
              view: url.searchParams.get("view") ?? "history",
              before: url.searchParams.get("before"),
              terminal: url.searchParams.get("terminal") === "1",
            },
            frame.population,
          ),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/artifact") {
        const frame = historyFrame();
        const text = await readArtifact(
          store,
          frame.population.researchId,
          {
            workerId: url.searchParams.get("worker") ?? "",
            seq: frame.seq,
            kind: url.searchParams.get("kind"),
            evaluationId: url.searchParams.get("evaluation_id"),
          },
          frame.population,
        );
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
            "This research is open for read-only inspection. Use /evoresearch start to fork it.",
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
          result = service.pause(input.request_id);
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
            task = parseTaskText(
              t.raw,
              t.path,
              t.spec,
              researchTask(service.research()).repo,
            );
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
          if (!canAcceptResearcherInput(service.research()))
            fail(
              "Resume the research before compacting; Researcher must be running or idle",
              "conflict",
            );
          if (!options.compact) fail("Researcher is unavailable", "conflict");
          await options.compact(input.request_id, input.instructions);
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
    server.listen(bindPort, bindHost, () => resolve());
  });
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("No server address");
  const advertisedHost =
    bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost === "::" ? "::1" : bindHost;
  if (allowedHosts) {
    allowedHosts.add(hostAt(bindHost, bound.port));
    allowedHosts.add(hostAt(advertisedHost, bound.port));
    allowedHosts.add(hostAt(bound.address, bound.port));
    if (bindHost === "0.0.0.0" || bindHost === "::") {
      for (const records of Object.values(networkInterfaces()))
        for (const iface of records ?? [])
          if (bindHost === "::" || iface.family === "IPv4")
            allowedHosts.add(hostAt(iface.address, bound.port));
    }
  }
  address = scheme + "://" + hostAt(advertisedHost, bound.port);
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

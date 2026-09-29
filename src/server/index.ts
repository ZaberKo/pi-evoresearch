import { ResearchUsageReader } from "./research-usage.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { sessionDisplay } from "../pi/session-display.js";
import type { RemoteSession } from "../runner/process-session.js";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { parseConfig } from "../config/index.js";
import { experimentRelativePath } from "../worker-paths.js";
import { isResearchStopped } from "../domain/research.js";
import { researchTask } from "../task/index.js";
import { parseTaskText } from "../task/index.js";
import { readSessionLog } from "./session-log.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile, open, stat, realpath } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Store } from "../store/index.js";
import type { ResearchService } from "../supervisor/service.js";
import { Queries, publicWorker } from "../store/queries.js";
import { fail, inside, errorMessage } from "../util.js";
import { git, readAt } from "../git.js";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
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
async function readRecordedLogTail(
  path: string,
  bytes: number,
  limit = 1024 * 1024,
): Promise<string> {
  const f = await open(path, "r");
  try {
    if ((await f.stat()).size < bytes)
      fail("Recorded execution log has been truncated");
    const length = Math.min(bytes, limit);
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await f.read(
        buf,
        offset,
        length - offset,
        bytes - length + offset,
      );
      if (!bytesRead) fail("Recorded execution log has been truncated");
      offset += bytesRead;
    }
    const text = buf.toString("utf8");
    return bytes > limit ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    await f.close();
  }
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
    onReleaseViewer?: () => Promise<void>;
  } = {},
) {
  const researchId = service.researchId;
  const config = service.research().config.effective;
  const bindIp = options.ip ?? config.dashboard_ip;
  const bindPort = options.port ?? config.dashboard_port;
  parseConfig({ dashboard_ip: bindIp, dashboard_port: bindPort });
  const hostAt = (ip: string, port: number) =>
    new URL(`http://${isIP(ip) === 6 ? `[${ip}]` : ip}:${port}`).host;
  const allowedHosts = new Set<string>();
  const queries = new Queries(store, researchId);
  const usageReader = new ResearchUsageReader();
  const readUsage = () =>
    usageReader.read(
      store.researchSessionPaths(researchId),
      options.getSessions?.().map((session) => session.sessionManager),
    );
  const instance = service.research().instance_id;
  let stopping = false;
  const readOnly = () =>
    stopping ||
    Boolean(options.isStopping?.()) ||
    Boolean(options.readOnly) ||
    isResearchStopped(service.research());
  let address = "";
  const sockets = new Set<ServerResponse>();
  const cookieName =
    "evoresearch_" + researchId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const server = createServer((req, res) => {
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
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", address || "http://127.0.0.1");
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
    if (origin && origin !== `http://${requestHost}` && !developmentOrigin)
      fail("Origin is not allowed: " + origin, "forbidden");
    if (developmentOrigin) {
      res.setHeader("Access-Control-Allow-Origin", origin!);
      res.setHeader("Access-Control-Allow-Credentials", "true");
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
        instance_id: instance,
        protocol_version: 1,
        first_seq: 1,
        read_only: readOnly(),
        saved_viewer: Boolean(options.readOnly && options.onReleaseViewer),
        dashboard: { bind_ip: bindIp, configured_port: bindPort, address },
      });
      return;
    }
    const cookie = req.headers.cookie
      ?.split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith(cookieName + "="))
      ?.slice(cookieName.length + 1);
    const token =
      req.headers.authorization?.replace(/^Bearer\s+/, "") ?? cookie;
    if (url.pathname === "/api/session" && req.method === "POST") {
      const input = await body(req);
      if (typeof input.token !== "string") fail("Missing token", "forbidden");
      const cap = store.capability(input.token);
      if (cap?.research_id !== researchId || cap.role !== "admin")
        fail("Invalid session token", "forbidden");
      const session = store.issueToken(researchId, "admin");
      res.setHeader(
        "Set-Cookie",
        cookieName + "=" + session + "; HttpOnly; SameSite=Strict; Path=/api",
      );
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      const cap = token ? store.capability(token) : undefined;
      if (cap?.research_id !== researchId || cap.role !== "admin")
        fail("Authentication required", "forbidden");
      if (req.method === "POST" && !req.headers.authorization && !origin)
        fail("Origin required for cookie commands", "forbidden");
      if (req.method === "POST" && url.pathname === "/api/release-viewer") {
        if (!options.readOnly || !options.onReleaseViewer)
          fail("This server is not a saved viewer", "forbidden");
        res.once("finish", () => {
          void options.onReleaseViewer!().catch(() => {
            // The caller waits for the listener to close and reports failure.
          });
        });
        json(res, 200, { ok: true });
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
              active: counts.find((row) => row.state === "active")?.n ?? 0,
              queued: counts.find((row) => row.state === "queued")?.n ?? 0,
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
        const workerId = url.searchParams.get("worker") ?? "";
        const snap = store.snapshot(researchId, seq);
        const w = snap.workers.find((x) => x.worker_id === workerId);
        if (!w) fail("Unknown historical worker", "not_found");
        const kind = url.searchParams.get("kind");
        let text = "";
        if (kind === "assignment") text = w.assignment.content;
        else if (kind === "report" || kind === "result") {
          if (kind === "result" && !w.result)
            fail("This Worker has no submitted measured result", "not_found");
          if (!w.report || !w.final_commit)
            fail("No report at this point", "not_found");
          text = await readAt(
            researchTask(snap.research).repo,
            w.final_commit,
            kind === "result"
              ? experimentRelativePath(w) + "/result.json"
              : experimentRelativePath(w) + "/report.md",
          );
        } else if (kind === "diff") {
          const commit = w.final_commit ?? w.candidate_commit;
          if (!commit)
            fail("No committed candidate at this point", "not_found");
          text = await git(researchTask(snap.research).repo, [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            w.parent_commit,
            commit,
            "--",
          ]);
        } else if (kind === "log") {
          const evaluationId = url.searchParams.get("evaluation_id");
          const visible = snap.evaluations.filter(
            (x) => x.worker_id === workerId,
          );
          const e =
            evaluationId === null
              ? visible.at(-1)
              : visible.find((x) => x.evaluation_id === evaluationId);
          if (!e)
            fail(
              "No matching execution for this Worker at this point",
              "not_found",
            );
          const mark = store.watermarkedSession(
            researchId,
            "log:" + e.evaluation_id,
            snap.as_of_seq,
          );
          if (!mark) fail("No recorded log at this point", "not_found");
          text = await readRecordedLogTail(mark.path, mark.bytes);
        } else fail("Unknown artifact kind");
        json(res, 200, { text: text.slice(0, 1024 * 1024) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/commands") {
        const input = await body(req);
        if (readOnly())
          fail(
            "This research is open for read-only inspection. Use /evoresearch start to load saved progress.",
            "forbidden",
          );
        if (
          typeof input.request_id !== "string" ||
          !input.request_id.trim() ||
          input.request_id.length > 200
        )
          fail("request_id is required");
        let result: { seq: number } | undefined;
        if (input.command === "stop") {
          if (!options.onStop)
            fail("This server cannot stop the research", "forbidden");
          // Close admission before replying, including commands from a second
          // attached client while roles are still saving their final records.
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
    if (req.method !== "GET") fail("Unsupported method");
    const root =
      options.webDirectory ??
      fileURLToPath(new URL("../web/", import.meta.url));
    let path = resolve(root, "." + decodeURIComponent(url.pathname));
    if (!inside(root, path)) fail("Invalid asset path", "forbidden");
    try {
      if ((await stat(path)).isDirectory()) path = join(path, "index.html");
    } catch {
      if (extname(path)) fail("Asset not found", "not_found");
      path = join(root, "index.html");
    }
    const actual = await realpath(path);
    if (!inside(await realpath(root), actual))
      fail("Invalid asset", "forbidden");
    const bytes = await readFile(actual);
    res.writeHead(200, {
      "Content-Type": MIME[extname(path)] ?? "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control":
        extname(path) === ".html"
          ? "no-store"
          : "public, max-age=31536000, immutable",
      "Content-Security-Policy":
        "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
    });
    res.end(bytes);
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
  address = "http://" + hostAt(advertisedIp, bound.port);
  return {
    address,
    server,
    async close() {
      for (const socket of sockets) socket.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

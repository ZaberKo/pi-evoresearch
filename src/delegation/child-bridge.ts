import {
  hasUsageScope,
  usageScopeType,
  researchToolUsage,
} from "../pi/usage.js";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  mkdtemp,
  writeFile,
  readFile,
  rename,
  mkdir,
  rm,
  chmod,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolCallEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeBinding } from "./runtime-bridge.js";
import { fetchLocal } from "../local-http.js";

interface Connection {
  address: string;
  token: string;
}
interface ChildContext {
  cwd: string;
  sessionId: string;
  sessionFile?: string;
}
interface Manifest {
  waitToolName: string | null;
  tools: Omit<ToolDefinition, "execute">[];
}
type Line =
  | { kind: "result"; value: unknown }
  | { kind: "update"; value: unknown }
  | { kind: "error"; message: string };
const LIMIT = 64 * 1024 * 1024;
const CONNECTION_LOCKS = Symbol.for("pi-evoresearch.child-connection-locks.v1");
async function withConnectionLock<T>(
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  const root = globalThis as typeof globalThis & {
    [CONNECTION_LOCKS]?: Map<string, Promise<void>>;
  };
  const locks = (root[CONNECTION_LOCKS] ??= new Map());
  const previous = locks.get(path) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => held);
  locks.set(path, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (locks.get(path) === tail) locks.delete(path);
  }
}
const failure = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Only the public context fields used by the research bridge cross the process boundary. */
function context(value: ChildContext): ExtensionToolContext {
  if (typeof value?.cwd !== "string" || typeof value?.sessionId !== "string")
    throw new Error("Invalid research helper context.");
  return {
    cwd: value.cwd,
    // Only research queries and managed Bash execute on this side of the bridge.
    // Nested calls belong to the child's Pi session, where its hooks and history live.
    tools: [],
    executeTool: async () => {
      throw new Error("Nested tools must execute in the owning child session.");
    },
    sessionManager: {
      getSessionId: () => value.sessionId,
      getSessionFile: () => value.sessionFile,
    },
  } as unknown as ExtensionToolContext;
}
function childContext(ctx: ExtensionContext): ChildContext {
  return {
    cwd: ctx.cwd,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile?.(),
  };
}
async function body(request: IncomingMessage): Promise<Record<string, any>> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > LIMIT)
      throw new Error("Research helper request exceeds 64 MiB.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
/** Owns the research tools and role checks exposed to native child sessions. */
export async function createChildBridge(options: {
  binding: RuntimeBinding;
  waitToolName?: () => string | null;
  directory?: string;
  onSession?: (path: string) => void;
  /** Stable native-session resource retained by upstream resume contracts. */
  entryPath?: string;
}): Promise<{ entryPath: string; dispose(): Promise<void> }> {
  const token = randomBytes(32).toString("hex");
  const active = new Set<AbortController>();
  const requests = new Set<Promise<void>>();
  let closed = false;
  let disposal: Promise<void> | undefined;
  const server = createServer((request, response) => {
    const serving = serve(request, response)
      .catch((error) => {
        if (response.destroyed) return;
        if (!response.headersSent) {
          response.statusCode = 500;
          response.setHeader("Content-Type", "application/x-ndjson");
        }
        response.end(
          JSON.stringify({ kind: "error", message: failure(error) }) + "\n",
        );
      })
      .finally(() => requests.delete(serving));
    requests.add(serving);
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  server.headersTimeout = 10_000;
  const serve = async (request: IncomingMessage, response: ServerResponse) => {
    const supplied = request.headers.authorization;
    const expected = "Bearer " + token;
    if (
      request.method !== "POST" ||
      typeof supplied !== "string" ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    ) {
      response.writeHead(403).end();
      return;
    }
    if (closed) throw new Error("The owning research role has stopped.");
    const controller = new AbortController();
    active.add(controller);
    const abort = () =>
      controller.abort(new Error("Research helper disconnected."));
    request.once("aborted", abort);
    response.once("close", abort);
    response.setHeader("Content-Type", "application/x-ndjson");
    const send = (line: Line): Promise<void> => {
      if (controller.signal.aborted || response.destroyed)
        return Promise.resolve();
      if (response.write(JSON.stringify(line) + "\n")) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const finish = () => {
          response.off("drain", finish);
          response.off("close", finish);
          resolve();
        };
        response.once("drain", finish);
        response.once("close", finish);
      });
    };
    try {
      const input = await body(request);
      if (request.url === "/session") {
        if (typeof input.path !== "string")
          throw new Error("Missing helper session path.");
        options.onSession?.(input.path);
        send({ kind: "result", value: null });
      } else if (request.url === "/release") {
        options.binding.releaseSession?.(
          context(input.context).sessionManager.getSessionId(),
        );
        send({ kind: "result", value: null });
      } else if (request.url === "/manifest") {
        const tools = options.binding.queryTools.map(
          ({
            name,
            label,
            description,
            parameters,
            promptSnippet,
            promptGuidelines,
            constrainedSampling,
            executionMode,
          }) => ({
            name,
            label,
            description,
            parameters,
            promptSnippet,
            promptGuidelines,
            constrainedSampling,
            executionMode,
          }),
        );
        send({
          kind: "result",
          value: {
            waitToolName: options.waitToolName?.() ?? null,
            tools,
          } satisfies Manifest,
        });
      } else if (request.url === "/guard") {
        send({
          kind: "result",
          value:
            (await options.binding.guard?.(
              input.event as ToolCallEvent,
              context(input.context),
            )) ?? null,
        });
      } else if (request.url === "/tool") {
        const tool = options.binding.queryTools.find(
          (candidate) => candidate.name === input.name,
        );
        if (!tool)
          throw new Error(
            "This research role does not provide helper tool " + input.name,
          );
        const ctx = context(input.context);
        const blocked = await options.binding.guard?.(
          {
            type: "tool_call",
            toolName: input.name,
            toolCallId: input.id,
            input: input.input,
          } as ToolCallEvent,
          ctx,
        );
        if (blocked?.block) throw new Error(blocked.reason);
        send({
          kind: "result",
          value: await tool.execute(
            input.id,
            input.input,
            controller.signal,
            (update) => send({ kind: "update", value: update }),
            ctx,
          ),
        });
      } else throw new Error("Unknown research helper operation.");
      response.end();
    } finally {
      active.delete(controller);
      controller.abort(new Error("Research helper request finished."));
    }
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Research helper endpoint did not bind.");
  const connection = { address: "http://127.0.0.1:" + address.port, token };
  let directory: string | undefined;
  let entryPath: string;
  let connectionPath: string | undefined;
  const atomicWrite = async (path: string, content: string) => {
    const staging = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(staging, content, { mode: 0o600 });
      await rename(staging, path);
    } finally {
      await rm(staging, { force: true });
    }
  };
  const revokeConnection = async () => {
    if (!connectionPath) return;
    await withConnectionLock(connectionPath, async () => {
      try {
        const current = JSON.parse(
          await readFile(connectionPath!, "utf8"),
        ) as Connection;
        if (current.token === token) await rm(connectionPath!, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    });
  };
  try {
    if (options.entryPath) {
      entryPath = resolve(options.entryPath);
      await mkdir(dirname(entryPath), { recursive: true, mode: 0o700 });
      connectionPath = entryPath + ".connection.json";
    } else {
      directory = await mkdtemp(
        join(options.directory ?? tmpdir(), "evoresearch-child-"),
      );
      await chmod(directory, 0o700);
      entryPath = join(directory, "bridge.mjs");
      connectionPath = join(directory, "connection.json");
    }
    const current = fileURLToPath(import.meta.url);
    const compiled = current.endsWith(".ts")
      ? fileURLToPath(
          new URL("../../dist/delegation/child-bridge.js", import.meta.url),
        )
      : current;
    if (!existsSync(compiled))
      throw new Error(
        "Build the evoresearch runtime before launching Subagents.",
      );
    await withConnectionLock(connectionPath, async () => {
      await atomicWrite(
        entryPath,
        "import { readFile } from 'node:fs/promises';\n" +
          "import { runtimeLoader } from " +
          JSON.stringify(
            new URL("../../extensions/runtime.ts", pathToFileURL(compiled))
              .href,
          ) +
          ";\n" +
          "export default async function(pi) { const loader = await runtimeLoader(); const { connectChildBridge } = await loader.import(" +
          JSON.stringify(pathToFileURL(compiled).href) +
          "); const connection = JSON.parse(await readFile(" +
          JSON.stringify(connectionPath) +
          ", 'utf8')); await connectChildBridge(pi, connection); }\n",
      );
      await atomicWrite(connectionPath!, JSON.stringify(connection));
    });
  } catch (error) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
    else await revokeConnection();
    throw error;
  }
  return {
    entryPath,
    dispose() {
      return (disposal ??= (async () => {
        closed = true;
        for (const controller of active)
          controller.abort(new Error("The owning research role has stopped."));
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        // Closing HTTP connections does not finish cancelled tools.
        // Keep their owner resources alive until asynchronous cleanup drains.
        await Promise.allSettled([...requests]);
        if (directory) await rm(directory, { recursive: true, force: true });
        else {
          // A replacement role may already have rebound this native session. An
          // older disposer must never remove the replacement's connection.
          await revokeConnection();
        }
      })());
    },
  };
}

async function exchange(
  connection: Connection,
  route: string,
  value: unknown,
  signal?: AbortSignal,
  onLine?: (line: Line) => Promise<void> | void,
): Promise<unknown> {
  const response = await fetchLocal(connection.address + route, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + connection.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(value),
    signal,
  });
  if (
    (!response.ok &&
      !response.headers
        .get("content-type")
        ?.includes("application/x-ndjson")) ||
    !response.body
  )
    throw new Error(
      "Research helper bridge refused request (" + response.status + ").",
    );
  const decoder = new TextDecoder();
  let buffer = "",
    result: unknown,
    complete = false;
  const receive = async (line: string) => {
    const parsed = JSON.parse(line) as Line;
    if (parsed.kind === "error") throw new Error(parsed.message);
    if (parsed.kind === "result") {
      result = parsed.value;
      complete = true;
    } else await onLine?.(parsed);
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line) await receive(line);
    }
    if (buffer.length > LIMIT)
      throw new Error("Research helper response exceeds 64 MiB per event.");
  }
  buffer += decoder.decode();
  if (buffer.trim()) await receive(buffer);
  if (!complete)
    throw new Error(
      "Research helper connection ended before its result was recorded.",
    );
  return result;
}

/** Loaded by Pi as a required extension, alongside the child's own providers. */
export async function connectChildBridge(
  pi: ExtensionAPI,
  connection: Connection,
): Promise<void> {
  const lifetime = new AbortController();
  const manifest = (await exchange(
    connection,
    "/manifest",
    {},
    lifetime.signal,
  )) as Manifest;
  researchToolUsage(pi, () => manifest.waitToolName);
  pi.on("session_start", async (_event, ctx) => {
    if (!hasUsageScope(ctx.sessionManager))
      pi.appendEntry(usageScopeType, {
        session_id: ctx.sessionManager.getSessionId(),
      });
    const path = ctx.sessionManager.getSessionFile();
    if (path) await exchange(connection, "/session", { path }, lifetime.signal);
  });
  for (const tool of manifest.tools)
    pi.registerTool({
      ...tool,
      async execute(id, input, signal, onUpdate, ctx) {
        return (await exchange(
          connection,
          "/tool",
          { name: tool.name, id, input, context: childContext(ctx) },
          signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
          (line) => {
            if (line.kind === "update") onUpdate?.(line.value as never);
          },
        )) as Awaited<ReturnType<ToolDefinition["execute"]>>;
      },
    });
  pi.on("tool_call", async (event, ctx) => {
    try {
      return (await exchange(
        connection,
        "/guard",
        { event, context: childContext(ctx) },
        lifetime.signal,
      )) as { block: true; reason: string } | undefined;
    } catch (error) {
      return {
        block: true,
        reason: "Research helper bridge unavailable: " + failure(error),
      };
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    lifetime.abort(new Error("Research helper session closed."));
    // The parent may already have disposed the bridge during role shutdown.
    if (manifest.tools.some((tool) => tool.name === "list_workers"))
      await exchange(
        connection,
        "/release",
        { context: childContext(ctx) },
        AbortSignal.timeout(1000),
      ).catch(() => {});
  });
}

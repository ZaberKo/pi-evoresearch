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
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type DeferredHandle,
  type Model,
  type Provider,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ModelRuntime,
  ToolCallEvent,
  ToolDefinition,
  ModelRoute,
  VirtualModelDefinition,
} from "@earendil-works/pi-coding-agent";
import type { RuntimeBinding } from "./runtime-bridge.js";

interface Connection {
  address: string;
  token: string;
}
interface ChildContext {
  cwd: string;
  sessionId: string;
  sessionFile?: string;
  model?: Model<Api>;
  thinkingLevel?: ExtensionContext["thinkingLevel"];
}
interface ProviderDescription {
  id: string;
  name: string;
  models: readonly Model<Api>[];
  availableModels: string[];
  fetchDeferred: boolean;
  cancelDeferred: boolean;
}
interface Manifest {
  waitToolName: string | null;
  providers: ProviderDescription[];
  virtualModels: Omit<VirtualModelDefinition, "route">[];
  tools: Omit<ToolDefinition, "execute">[];
}
type Line =
  | { kind: "event"; value: AssistantMessageEvent }
  | { kind: "result"; value: unknown }
  | { kind: "update"; value: unknown }
  | { kind: "error"; message: string }
  | { kind: "callback"; id: string; name: string; args: unknown[] };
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

/** Model headers may contain credentials; the owner resolves them at request time. */
function publicModel(model: Model<Api>): Model<Api> {
  const { headers: _headers, ...metadata } = model;
  return metadata;
}

/** Only the public context fields used by the research bridge cross the process boundary. */
function context(value: ChildContext): ExtensionToolContext {
  if (typeof value?.cwd !== "string" || typeof value?.sessionId !== "string")
    throw new Error("Invalid research helper context.");
  return {
    cwd: value.cwd,
    model: value.model,
    thinkingLevel: value.thinkingLevel,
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
    model: ctx.model,
    thinkingLevel: ctx.thinkingLevel,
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
function terminal(
  model: Model<Api>,
  error: unknown,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: failure(error),
    timestamp: Date.now(),
  };
}

/**
 * One authenticated, loopback-only endpoint per owning role. Providers stay in
 * the owner, including extension closures, credentials and its LLM scheduler.
 * Required child extension paths carry this binding through native foreground,
 * background and nested launches without process-wide environment variables.
 */
export async function createChildBridge(options: {
  binding: RuntimeBinding;
  modelRuntime: ModelRuntime;
  waitToolName?: () => string | null;
  directory?: string;
  onSession?: (path: string) => void;
  /** Stable native-session resource retained by upstream resume contracts. */
  entryPath?: string;
}): Promise<{ entryPath: string; dispose(): Promise<void> }> {
  const token = randomBytes(32).toString("hex");
  const active = new Set<AbortController>();
  const requests = new Set<Promise<void>>();
  const callbacks = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: unknown): void;
    }
  >();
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
      if (request.url === "/callback") {
        const callback = callbacks.get(input.id);
        if (!callback) throw new Error("Expired research provider callback.");
        callbacks.delete(input.id);
        if (typeof input.error === "string")
          callback.reject(new Error(input.error));
        else callback.resolve(input.value);
        send({ kind: "result", value: null });
      } else if (request.url === "/session") {
        if (typeof input.path !== "string")
          throw new Error("Missing helper session path.");
        options.onSession?.(input.path);
        send({ kind: "result", value: null });
      } else if (request.url === "/manifest") {
        const available = options.modelRuntime.getAvailableSnapshot();
        const providers = options.binding.providers.map((provider) => ({
          id: provider.id,
          name: provider.name,
          // A catalog entry alone cannot route. Register virtual models separately.
          models: provider
            .getModels()
            .filter((model) => model.api !== "pi-virtual")
            .map(publicModel),
          availableModels: available
            .filter((model) => model.provider === provider.id)
            .map((model) => model.id),
          fetchDeferred: !!provider.fetchDeferred,
          cancelDeferred: !!provider.cancelDeferred,
        }));
        const virtualModels = options.modelRuntime
          .getModels()
          .filter((model) => model.api === "pi-virtual")
          .map((model) => ({
            provider: model.provider,
            id: model.id,
            name: model.name,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            input: model.input,
            thinkingLevels: Object.entries(model.thinkingLevelMap ?? {})
              .filter(([, value]) => value !== null && value !== undefined)
              .map(([level]) => level) as ModelThinkingLevel[],
          }));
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
            providers,
            virtualModels,
            tools,
          } satisfies Manifest,
        });
      } else if (request.url === "/route") {
        const model = options.modelRuntime.getModel(input.provider, input.id);
        if (!model || model.api !== "pi-virtual")
          throw new Error("Unknown research virtual model " + input.id);
        const route = await options.modelRuntime.resolveModel(
          model,
          input.messages,
          {
            reason: input.reason,
            thinkingLevel: input.thinkingLevel,
            state: input.state,
            failed: input.failed,
            signal: controller.signal,
          },
        );
        if (
          !options.binding.providers.some(
            ({ id }) => id === route.model.provider,
          )
        )
          throw new Error(
            "Routed provider is unavailable in the owning research role: " +
              route.model.provider,
          );
        send({
          kind: "result",
          value: {
            ...route,
            model: publicModel(route.model),
            // Returning the request's state means "keep it" in Pi. JSON cannot
            // preserve object identity; undefined has the same public meaning.
            state: route.state === input.state ? undefined : route.state,
          },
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
      } else if (request.url === "/provider") {
        const provider = options.binding.providers.find(
          (candidate) => candidate.id === input.provider,
        );
        if (!provider)
          throw new Error("Unknown research provider " + input.provider);
        const model = options.modelRuntime.getModel(
          provider.id,
          input.model?.id,
        );
        if (!model)
          throw new Error("Unknown research model " + input.model?.id);
        const auth = await options.modelRuntime.getAuth(model, {
          signal: controller.signal,
        });
        if (!auth)
          throw new Error(
            "Research provider is no longer authenticated: " + provider.id,
          );
        const streamOptions = {
          ...input.options,
          ...auth.auth,
          ...(auth.env ? { env: auth.env } : {}),
          headers: { ...input.options?.headers, ...auth.auth.headers },
          signal: controller.signal,
        };
        for (const name of ["onPayload", "onResponse"]) {
          if (!input.callbacks?.includes(name)) continue;
          streamOptions[name] = (...args: unknown[]) =>
            new Promise((resolve, reject) => {
              const id = randomUUID();
              const cancel = () => {
                callbacks.delete(id);
                reject(controller.signal.reason);
              };
              if (controller.signal.aborted) {
                cancel();
                return;
              }
              callbacks.set(id, {
                resolve(value) {
                  controller.signal.removeEventListener("abort", cancel);
                  resolve(value);
                },
                reject(error) {
                  controller.signal.removeEventListener("abort", cancel);
                  reject(error);
                },
              });
              controller.signal.addEventListener("abort", cancel, {
                once: true,
              });
              send({
                kind: "callback",
                id,
                name,
                args: [args[0], publicModel(model)],
              });
            });
        }
        if (input.method === "cancelDeferred") {
          if (!provider.cancelDeferred)
            throw new Error("Provider does not support deferred cancellation.");
          await provider.cancelDeferred(
            model,
            input.context as DeferredHandle,
            streamOptions,
          );
          send({ kind: "result", value: null });
        } else {
          const stream =
            input.method === "stream"
              ? provider.stream(
                  model,
                  normalizeContext(input.context as Context),
                  streamOptions,
                )
              : input.method === "streamSimple"
                ? provider.streamSimple(
                    model,
                    normalizeContext(input.context as Context),
                    streamOptions,
                  )
                : input.method === "fetchDeferred" && provider.fetchDeferred
                  ? provider.fetchDeferred(
                      model,
                      input.context as DeferredHandle,
                      streamOptions,
                    )
                  : undefined;
          if (!stream)
            throw new Error(
              "Unsupported research provider method " + input.method,
            );
          for await (const event of stream) {
            if (controller.signal.aborted) break;
            await send({ kind: "event", value: event });
          }
          if (!controller.signal.aborted)
            send({ kind: "result", value: await stream.result() });
        }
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
        for (const callback of callbacks.values())
          callback.reject(new Error("The owning research role has stopped."));
        callbacks.clear();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        // Closing HTTP connections does not finish cancelled tools/providers.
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
  const response = await fetch(connection.address + route, {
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

/** Loaded by Pi as a required extension, before resolving the child's model. */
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
  const proxies = new Map<string, Provider>();
  const invokeProvider = (
    description: ProviderDescription,
    method: string,
    model: Model<Api>,
    requestContext: unknown,
    options: Record<string, any> = {},
  ) => {
    // Upstream may use retained model services for completion-intent arbitration
    // after child session_shutdown. The owner's endpoint, plus the request's own
    // cancellation, remains authoritative for those requests.
    const signal: AbortSignal | undefined = options.signal;
    const callbacks = ["onPayload", "onResponse"].filter(
      (name) => typeof options[name] === "function",
    );
    const serializable = { ...options };
    delete serializable.signal;
    for (const name of callbacks) delete serializable[name];
    // Authentication belongs to the owner; never forward child credentials.
    delete serializable.apiKey;
    delete serializable.env;
    return {
      signal,
      run: (onEvent?: (event: AssistantMessageEvent) => void) =>
        exchange(
          connection,
          "/provider",
          {
            provider: description.id,
            method,
            model,
            context: requestContext,
            options: serializable,
            callbacks,
          },
          signal,
          async (line) => {
            if (line.kind === "event") onEvent?.(line.value);
            if (line.kind === "callback") {
              let value: unknown, error: string | undefined;
              try {
                value = await options[line.name](...line.args);
              } catch (caught) {
                error = failure(caught);
              }
              await exchange(
                connection,
                "/callback",
                { id: line.id, value, error },
                signal,
              );
            }
          },
        ),
    };
  };
  for (const description of manifest.providers) {
    const stream = (
      method: string,
      model: Model<Api>,
      requestContext: unknown,
      options?: Record<string, any>,
    ) => {
      const output = createAssistantMessageEventStream();
      const request = invokeProvider(
        description,
        method,
        model,
        requestContext,
        options,
      );
      void request
        .run((event) => output.push(event))
        .then(
          (result) => output.end(result as AssistantMessage),
          (error) => {
            const message = terminal(
              model,
              error,
              request.signal?.aborted === true,
            );
            output.push({
              type: "error",
              reason: message.stopReason as "aborted" | "error",
              error: message,
            });
            output.end(message);
          },
        );
      return output;
    };
    const provider: Provider = {
      id: description.id,
      name: description.name,
      auth: {
        apiKey: {
          name: "Owning research role",
          async resolve() {
            return description.availableModels.length
              ? { auth: { apiKey: "evoresearch-parent" } }
              : undefined;
          },
        },
      },
      getModels: () => description.models,
      filterModels: (models) =>
        models.filter((model) =>
          description.availableModels.includes(model.id),
        ),
      stream: (model, requestContext, options) =>
        stream("stream", model, requestContext, options),
      streamSimple: (model, requestContext, options) =>
        stream("streamSimple", model, requestContext, options),
      ...(description.fetchDeferred
        ? ({
            fetchDeferred: (model, requestContext, options) =>
              stream("fetchDeferred", model, requestContext, options),
          } satisfies Pick<Provider, "fetchDeferred">)
        : {}),
      ...(description.cancelDeferred
        ? ({
            cancelDeferred: async (model, requestContext, options) => {
              await invokeProvider(
                description,
                "cancelDeferred",
                model,
                requestContext,
                options,
              ).run();
            },
          } satisfies Pick<Provider, "cancelDeferred">)
        : {}),
    };
    proxies.set(provider.id, provider);
    pi.registerProvider(provider);
  }
  for (const definition of manifest.virtualModels)
    pi.registerVirtualModel({
      ...definition,
      async route(request) {
        // Pi in the child owns branch state. The owner resolves each request once
        // and keeps provider credentials and scheduling on its side of the bridge.
        return (await exchange(
          connection,
          "/route",
          {
            provider: definition.provider,
            id: definition.id,
            messages: request.messages,
            reason: request.reason,
            thinkingLevel: request.thinkingLevel,
            state: request.state,
            failed: request.failed?.message,
          },
          request.signal,
        )) as ModelRoute;
      },
    });
  pi.on("before_agent_start", (_event, ctx) => {
    // Ambient child extensions may register models not present in the owner.
    // Such providers must not accidentally bypass its scheduler and lifecycle.
    const providerIds = new Set(
      ctx.modelRegistry.getAll().map((model) => model.provider),
    );
    for (const id of providerIds) {
      const provider = ctx.modelRegistry.getProvider(id);
      if (!provider) continue;
      const proxy = proxies.get(provider.id);
      if (proxy) {
        pi.registerProvider(proxy);
        continue;
      }
      const denied = (model: Model<Api>) => {
        const output = createAssistantMessageEventStream();
        const error = terminal(
          model,
          "This provider is unavailable in the owning research role: " +
            provider.id,
          false,
        );
        output.push({ type: "error", reason: "error", error });
        output.end(error);
        return output;
      };
      pi.registerProvider({
        id: provider.id,
        name: provider.name,
        auth: provider.auth,
        getModels: () => provider.getModels(),
        stream: denied,
        streamSimple: denied,
        ...(provider.fetchDeferred ? { fetchDeferred: denied } : {}),
        ...(provider.cancelDeferred
          ? {
              cancelDeferred: async () => {
                throw new Error(
                  "Provider is unavailable in the owning research role.",
                );
              },
            }
          : {}),
      });
    }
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
  pi.on("session_shutdown", () =>
    lifetime.abort(new Error("Research helper session closed.")),
  );
}

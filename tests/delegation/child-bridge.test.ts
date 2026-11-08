import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ModelRuntime,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionVirtualModel,
  type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  type Provider,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  createChildBridge,
  connectChildBridge,
} from "../../src/delegation/child-bridge.js";
import type { RuntimeBinding } from "../../src/delegation/runtime-bridge.js";
import { Store } from "../../src/store/index.js";
import { LLMScheduler } from "../../src/llm/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type { Research } from "../../src/protocol/index.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bridge(label: string, options: Partial<RuntimeBinding> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "evo-child-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "test" }],
    tokensPerSecond: Infinity,
  });
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(directory, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(faux.provider);
  await runtime.refresh({ allowNetwork: false });
  faux.setResponses([fauxAssistantMessage(label)]);
  const binding: RuntimeBinding = {
    providers: [faux.provider],
    queryTools: [],
    ...options,
  };
  const handle = await createChildBridge({
    binding,
    modelRuntime: runtime,
    directory,
  });
  cleanups.push(() => handle.dispose());
  return { ...handle, faux, runtime, directory, binding };
}

async function connectedRuntime(handle: Awaited<ReturnType<typeof bridge>>) {
  const child = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(handle.directory, "child-auth.json"),
    refreshOnCreate: false,
  });
  const connection = JSON.parse(
    await readFile(join(dirname(handle.entryPath), "connection.json"), "utf8"),
  );
  await connectChildBridge(
    {
      registerProvider: (value: Provider) =>
        child.registerNativeProvider(value),
      registerVirtualModel(value: ExtensionVirtualModel) {
        child.registerVirtualModel({
          ...value,
          route: (request) => value.route(request, {} as ExtensionContext),
        });
      },
      registerTool() {},
      on() {},
    } as unknown as ExtensionAPI,
    connection,
  );
  await child.refresh({ allowNetwork: false });
  return child;
}

function inChild(entryPath: string, operation: string) {
  const setup = `
    const providers = new Map(), tools = new Map(), handlers = new Map();
    const pi = {
      registerProvider(provider) { providers.set(provider.id, provider); },
      registerTool(tool) { tools.set(tool.name, tool); },
      on(event, handler) { handlers.set(event, handler); }
    };
    const extension = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
    await extension.default(pi);
    const provider = providers.get("faux"), model = provider.getModels()[0];
    const ctx = { cwd: "/child/worktree", sessionManager: { getSessionId: () => "child-session" } };
    ${operation}
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", setup], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (value) => {
    stdout += value.toString();
  });
  child.stderr.on("data", (value) => {
    stderr += value.toString();
  });
  return {
    child,
    result: new Promise<any>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (code !== 0)
          reject(new Error("Helper process exited " + code + ": " + stderr));
        else {
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(
              new Error("Invalid helper process output: " + stdout + stderr),
            );
          }
        }
      });
    }),
  };
}

describe("required research helper bridge", () => {
  it.each(["faux", "router"])(
    "routes inherited virtual models under %s through the owner and preserves child request state",
    async (provider) => {
      const handle = await bridge("routed in the owner");
      const physical = handle.runtime.getModel("faux", "test")!;
      const routed: ModelRouteRequest[] = [];
      handle.runtime.registerVirtualModel({
        provider,
        id: "auto",
        name: "Auto",
        route(request) {
          routed.push(request);
          return {
            model: physical,
            thinkingLevel: "off",
            state: {
              count:
                ((request.state as { count?: number } | undefined)?.count ??
                  0) + 1,
            },
          };
        },
      });
      const child = await connectedRuntime(handle);
      const selected = child.getModel(provider, "auto")!;
      expect(selected.thinkingLevelMap).toEqual(
        handle.runtime.getModel(provider, "auto")!.thinkingLevelMap,
      );
      const messages = [
        { role: "user" as const, content: "Child task", timestamp: Date.now() },
      ];
      const first = await child.resolveModel(selected, messages, {
        reason: "user",
        thinkingLevel: "off",
      });
      const second = await child.resolveModel(selected, messages, {
        reason: "continuation",
        thinkingLevel: "off",
        state: first.state,
      });
      const failed = {
        ...fauxAssistantMessage(""),
        provider: "faux",
        model: "test",
        stopReason: "error" as const,
        errorMessage: "Retry this request",
      };
      const third = await child.resolveModel(selected, messages, {
        reason: "retry",
        thinkingLevel: "off",
        state: second.state,
        failed,
      });
      expect(routed.map(({ reason }) => reason)).toEqual([
        "user",
        "continuation",
        "retry",
      ]);
      expect(routed[1]!.state).toEqual({ count: 1 });
      expect(routed[2]!.failed?.message).toEqual(failed);
      expect(third).toMatchObject({
        model: { provider: "faux", id: "test" },
        state: { count: 3 },
      });
      expect(routed[0]!.messages).toEqual(messages);
      handle.runtime.registerVirtualModel({
        provider,
        id: "auto",
        name: "Auto",
        route(request) {
          return {
            model: physical,
            thinkingLevel: "off",
            state: request.state,
          };
        },
      });
      const unchanged = await child.resolveModel(selected, messages, {
        reason: "continuation",
        thinkingLevel: "off",
        state: third.state,
      });
      expect(unchanged.state).toBeUndefined();
      const answer = await child.completeSimple(first.model, { messages });
      expect(answer.content).toEqual([
        { type: "text", text: "routed in the owner" },
      ]);
      expect(handle.faux.state.callCount).toBe(1);
    },
  );

  it("cancels a helper's pending virtual route when its request is aborted", async () => {
    const handle = await bridge("unused");
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    let cancelled!: () => void;
    const cancellation = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    handle.runtime.registerVirtualModel({
      provider: "router",
      id: "auto",
      name: "Auto",
      async route(request) {
        started();
        await new Promise<void>((resolve) =>
          request.signal!.addEventListener(
            "abort",
            () => {
              cancelled();
              resolve();
            },
            { once: true },
          ),
        );
        throw request.signal!.reason;
      },
    });
    const child = await connectedRuntime(handle);
    const controller = new AbortController();
    const route = child.resolveModel(child.getModel("router", "auto")!, [], {
      reason: "user",
      thinkingLevel: "off",
      signal: controller.signal,
    });
    const rejected = expect(route).rejects.toThrow();
    await began;
    controller.abort(new Error("Child request cancelled"));
    await rejected;
    await cancellation;
    expect(handle.faux.state.callCount).toBe(0);
  });

  it("carries an in-memory provider, tool progress and live role guard into another process", async () => {
    const contexts: unknown[] = [];
    const handle = await bridge("from the owning role", {
      queryTools: [
        {
          name: "get_worker",
          label: "Worker",
          description: "Read one Worker.",
          parameters: Type.Object({ worker_id: Type.String() }),
          async execute(_id, input, _signal, update, ctx) {
            contexts.push({
              cwd: ctx.cwd,
              id: ctx.sessionManager.getSessionId(),
            });
            update?.({
              content: [{ type: "text", text: "reading" }],
              details: {},
            });
            return {
              content: [
                {
                  type: "text",
                  text: (input as { worker_id: string }).worker_id,
                },
              ],
              details: { owner: "research-a" },
            };
          },
        },
      ],
      async guard(event, ctx) {
        contexts.push({
          tool: event.toolName,
          cwd: ctx.cwd,
          id: ctx.sessionManager.getSessionId(),
        });
        if (event.toolName === "complete_worker")
          return { block: true, reason: "Helpers cannot complete Workers." };
      },
    });
    const child = inChild(
      handle.entryPath,
      `
      const output = provider.streamSimple(model, { messages: [] });
      const result = await output.result();
      const progress = [];
      const tool = await tools.get("get_worker").execute("call", { worker_id: "worker-a" }, undefined, value => progress.push(value), ctx);
      const blocked = await handlers.get("tool_call")({type:"tool_call",toolName:"complete_worker",toolCallId:"end",input:{}}, ctx);
      console.log(JSON.stringify({result,tool,progress,blocked,auth:await provider.auth.apiKey.resolve({})}));
    `,
    );
    const result = await child.result;
    expect(result.result.content).toEqual([
      { type: "text", text: "from the owning role" },
    ]);
    expect(result.tool.details).toEqual({ owner: "research-a" });
    expect(result.progress).toHaveLength(1);
    expect(result.blocked).toEqual({
      block: true,
      reason: "Helpers cannot complete Workers.",
    });
    expect(result.auth.auth.apiKey).toBe("evoresearch-parent");
    expect(contexts).toContainEqual({
      cwd: "/child/worktree",
      id: "child-session",
    });
    expect(handle.faux.state.callCount).toBe(1);
  });

  it("keeps simultaneous roles and their providers isolated", async () => {
    const a = await bridge("research-a"),
      b = await bridge("research-b");
    const operation = `console.log(JSON.stringify(await provider.streamSimple(model, {messages:[]}).result()));`;
    const [first, second] = await Promise.all([
      inChild(a.entryPath, operation).result,
      inChild(b.entryPath, operation).result,
    ]);
    expect(first.content[0].text).toBe("research-a");
    expect(second.content[0].text).toBe("research-b");
    expect(a.faux.state.callCount).toBe(1);
    expect(b.faux.state.callCount).toBe(1);
  });

  it("rebinds a retained native-session entry after recovery without retaining old credentials or authority", async () => {
    const first = await bridge("old role");
    const second = await bridge("recovered role");
    const entryPath = join(
      first.directory,
      "native-session.jsonl.evoresearch-bridge.mjs",
    );
    const old = await createChildBridge({
      binding: first.binding,
      modelRuntime: first.runtime,
      entryPath,
    });
    cleanups.push(() => old.dispose());
    const originalEntry = await readFile(entryPath, "utf8");
    const oldConnection = JSON.parse(
      await readFile(entryPath + ".connection.json", "utf8"),
    );
    expect(originalEntry).not.toContain(oldConnection.token);
    expect(originalEntry).not.toContain(oldConnection.address);
    await old.dispose();
    expect(await readFile(entryPath, "utf8")).toBe(originalEntry);
    await expect(
      readFile(entryPath + ".connection.json", "utf8"),
    ).rejects.toThrow();
    const recovered = await createChildBridge({
      binding: second.binding,
      modelRuntime: second.runtime,
      entryPath,
    });
    cleanups.push(() => recovered.dispose());
    const result = await inChild(
      entryPath,
      `console.log(JSON.stringify(await provider.streamSimple(model,{messages:[]}).result()));`,
    ).result;
    expect(result.content[0].text).toBe("recovered role");
    expect(first.faux.state.callCount).toBe(0);
    // A late old disposer cannot revoke the replacement's independently owned endpoint.
    await old.dispose();
    expect(
      JSON.parse(await readFile(entryPath + ".connection.json", "utf8")).token,
    ).not.toBe(oldConnection.token);
  });

  it("does not let an older still-live bridge remove its replacement's session binding", async () => {
    const first = await bridge("old role"),
      second = await bridge("new role");
    const entryPath = join(first.directory, "session-bridge.mjs");
    const old = await createChildBridge({
      binding: first.binding,
      modelRuntime: first.runtime,
      entryPath,
    });
    cleanups.push(() => old.dispose());
    const replacement = await createChildBridge({
      binding: second.binding,
      modelRuntime: second.runtime,
      entryPath,
    });
    cleanups.push(() => replacement.dispose());
    await old.dispose();
    const result = await inChild(
      entryPath,
      `console.log(JSON.stringify(await provider.streamSimple(model,{messages:[]}).result()));`,
    ).result;
    expect(result.content[0].text).toBe("new role");
  });

  it("shares the owner's SQLite LLM concurrency limit across multiple background processes", async () => {
    const handle = await bridge("scheduled");
    const store = new Store(join(handle.directory, "state.sqlite"));
    cleanups.push(async () => store.close());
    store.createResearch({
      research_id: "bridge-concurrency",
      state_version: 0,
      config: mergeConfig({ llm: { max_concurrent_requests: 1 } }),
    } as unknown as Research);
    const scheduler = new LLMScheduler(
      store,
      "bridge-concurrency",
      "researcher:helpers",
    );
    handle.binding.providers = [scheduler.providerGate(handle.faux.provider)];
    let concurrent = 0,
      maximum = 0;
    const response = async () => {
      maximum = Math.max(maximum, ++concurrent);
      await new Promise((resolve) => setTimeout(resolve, 50));
      --concurrent;
      return fauxAssistantMessage("scheduled");
    };
    handle.faux.setResponses([response, response, response]);
    const operation = `console.log(JSON.stringify(await provider.streamSimple(model, {messages:[]}).result()));`;
    const results = await Promise.all(
      Array.from(
        { length: 3 },
        () => inChild(handle.entryPath, operation).result,
      ),
    );
    expect(
      results.every((result) => result.content[0].text === "scheduled"),
    ).toBe(true);
    expect(maximum).toBe(1);
    expect(store.db.prepare("SELECT status FROM llm_requests").all()).toEqual(
      [],
    );
  });

  it("bridges request/response callbacks without serializing their functions", async () => {
    const handle = await bridge("callbacks");
    let modified: unknown;
    handle.faux.setResponses([
      async (_ctx, options) => {
        modified = await options?.onPayload?.(
          { marker: "parent" },
          handle.faux.getModel(),
        );
        await options?.onResponse?.(
          { status: 200, headers: { test: "present" } },
          handle.faux.getModel(),
        );
        return fauxAssistantMessage("callback complete");
      },
    ]);
    const result = await inChild(
      handle.entryPath,
      `
      let response;
      const result = await provider.streamSimple(model, {messages:[]}, {
        onPayload: async payload => ({ ...payload, marker: "modified by child" }),
        onResponse: async value => { response = value; }
      }).result();
      console.log(JSON.stringify({result,response}));
    `,
    ).result;
    expect(modified).toEqual({ marker: "modified by child" });
    expect(result.response.headers.test).toBe("present");
    expect(result.result.content[0].text).toBe("callback complete");
  });

  it("keeps credential-bearing model headers in the owner while preserving provider authentication", async () => {
    const handle = await bridge("private model headers");
    const secret = "Bearer model-authorization-must-remain-in-owner";
    handle.faux.getModel().headers = { Authorization: secret };
    handle.runtime.registerNativeProvider(handle.faux.provider);
    await handle.runtime.refresh({ allowNetwork: false });
    let parentHeaders: unknown;
    handle.faux.setResponses([
      async (_context, options, _state, model) => {
        parentHeaders = options?.headers;
        expect(model.headers).toEqual({ Authorization: secret });
        await options?.onPayload?.({ request: "safe payload" }, model);
        return fauxAssistantMessage("authenticated in owner");
      },
    ]);
    const result = await inChild(
      handle.entryPath,
      `
      const requestBodies = [], requestModels = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (url, options) => {
        if (options?.body) requestBodies.push(JSON.parse(options.body));
        return originalFetch(url, options);
      };
      const result = await provider.streamSimple(model, {messages:[]}, {
        headers: { Authorization: "child override must not win" },
        onPayload: (payload, requestModel) => { requestModels.push(requestModel); return payload; }
      }).result();
      console.log(JSON.stringify({model,requestBodies,requestModels,result}));
    `,
    ).result;
    expect(result.result.content[0].text).toBe("authenticated in owner");
    expect(result.model).not.toHaveProperty("headers");
    expect(result.requestModels).toHaveLength(1);
    expect(result.requestModels[0]).not.toHaveProperty("headers");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(parentHeaders).toMatchObject({ Authorization: secret });
  });

  it("propagates tool cancellation from the child to the owner's execution", async () => {
    let cancelled = false;
    const handle = await bridge("cancellation", {
      queryTools: [
        {
          name: "bash",
          label: "Bash",
          description: "Run a command.",
          parameters: Type.Object({}),
          async execute(_id, _input, signal) {
            await new Promise<void>((resolve) =>
              signal!.addEventListener(
                "abort",
                () => {
                  cancelled = true;
                  resolve();
                },
                { once: true },
              ),
            );
            throw new Error("cancelled in owner");
          },
        },
      ],
    });
    const result = await inChild(
      handle.entryPath,
      `
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      try { await tools.get("bash").execute("bash",{},controller.signal,undefined,ctx); }
      catch (error) { console.log(JSON.stringify({aborted:controller.signal.aborted})); }
    `,
    ).result;
    expect(result.aborted).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("disconnects active requests and invalidates entry files when the owner closes", async () => {
    let begin!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let cancelled = false;
    const handle = await bridge("owner closes", {
      queryTools: [
        {
          name: "bash",
          label: "Bash",
          description: "Run a command.",
          parameters: Type.Object({}),
          async execute(_id, _input, signal) {
            begin();
            await new Promise<void>((resolve) =>
              signal!.addEventListener(
                "abort",
                () => {
                  cancelled = true;
                  resolve();
                },
                { once: true },
              ),
            );
            throw new Error("owner stopped");
          },
        },
      ],
    });
    const child = inChild(
      handle.entryPath,
      `
      try { await tools.get("bash").execute("bash",{},undefined,undefined,ctx); }
      catch (error) { console.log(JSON.stringify({failed:true})); }
    `,
    );
    await started;
    await handle.dispose();
    expect(await child.result).toEqual({ failed: true });
    expect(cancelled).toBe(true);
    await expect(readFile(handle.entryPath, "utf8")).rejects.toThrow();
  });

  it("waits for a cancelled helper tool to release its owner resources before disposal resolves", async () => {
    let begin!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let cleanedUp = false;
    const handle = await bridge("async cancellation cleanup", {
      queryTools: [
        {
          name: "bash",
          label: "Bash",
          description: "Run a command.",
          parameters: Type.Object({}),
          async execute(_id, _input, signal) {
            begin();
            await new Promise<void>((resolve) =>
              signal!.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
            // Process/provider cleanup may finish after its HTTP socket closes.
            await new Promise((resolve) => setTimeout(resolve, 50));
            cleanedUp = true;
            throw new Error("owner stopped");
          },
        },
      ],
    });
    const child = inChild(
      handle.entryPath,
      `
      try { await tools.get("bash").execute("bash",{},undefined,undefined,ctx); }
      catch (error) { console.log(JSON.stringify({failed:true})); }
    `,
    );
    await started;
    await handle.dispose();
    const cleanupFinishedAtDisposal = cleanedUp;
    expect(await child.result).toEqual({ failed: true });
    expect(cleanupFinishedAtDisposal).toBe(true);
  });
});

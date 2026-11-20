import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { createChildBridge } from "../../src/delegation/child-bridge.js";
import type { RuntimeBinding } from "../../src/delegation/runtime-bridge.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function bridge(label: string, options: Partial<RuntimeBinding> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "evo-child-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const binding: RuntimeBinding = {
    queryTools: [
      {
        name: "read_owner",
        label: "Owner",
        description: "Read the owning research.",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: label }], details: {} };
        },
      },
    ],
    ...options,
  };
  const handle = await createChildBridge({ binding, directory });
  cleanups.push(() => handle.dispose());
  return { ...handle, directory, binding };
}

function inChild(entryPath: string, operation: string) {
  const setup = `
    const tools = new Map(), handlers = new Map();
    const pi = {
      registerTool(tool) { tools.set(tool.name, tool); },
      on(event, handler) { handlers.set(event, handler); }
    };
    const extension = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
    await extension.default(pi);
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

const readOwner =
  'console.log(JSON.stringify((await tools.get("read_owner").execute("call", {}, undefined, undefined, ctx)).content[0].text));';

describe("required research helper bridge", () => {
  it("carries tool progress and live role guards into another process", async () => {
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
      const progress = [];
      const tool = await tools.get("get_worker").execute("call", { worker_id: "worker-a" }, undefined, value => progress.push(value), ctx);
      const blocked = await handlers.get("tool_call")({type:"tool_call",toolName:"complete_worker",toolCallId:"end",input:{}}, ctx);
      console.log(JSON.stringify({tool,progress,blocked}));
    `,
    );
    const result = await child.result;
    expect(result.tool.details).toEqual({ owner: "research-a" });
    expect(result.progress).toHaveLength(1);
    expect(result.blocked).toEqual({
      block: true,
      reason: "Helpers cannot complete Workers.",
    });
    expect(contexts).toContainEqual({
      cwd: "/child/worktree",
      id: "child-session",
    });
  });

  it("keeps simultaneous roles and their tool bindings isolated", async () => {
    const a = await bridge("research-a"),
      b = await bridge("research-b");
    const [first, second] = await Promise.all([
      inChild(a.entryPath, readOwner).result,
      inChild(b.entryPath, readOwner).result,
    ]);
    expect(first).toBe("research-a");
    expect(second).toBe("research-b");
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
      entryPath,
    });
    cleanups.push(() => recovered.dispose());
    const result = await inChild(entryPath, readOwner).result;
    expect(result).toBe("recovered role");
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
      entryPath,
    });
    cleanups.push(() => old.dispose());
    const replacement = await createChildBridge({
      binding: second.binding,
      entryPath,
    });
    cleanups.push(() => replacement.dispose());
    await old.dispose();
    const result = await inChild(entryPath, readOwner).result;
    expect(result).toBe("new role");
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
            // Tool cleanup may finish after its HTTP socket closes.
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

import { afterEach, expect, it } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHostModules } from "../../src/pi/host-modules.js";
import { subagentsPackagePath } from "../support/research-session.js";

const children = new Set<ChildProcess>();
afterEach(async () => {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolve();
          child.once("exit", () => resolve());
          child.kill("SIGKILL");
        }),
    ),
  );
  children.clear();
});

it("isolates native ESM plugin modules and process globals across independent role processes", async () => {
  const root = await mkdtemp(join(tmpdir(), "evo-extension-processes-"));
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "fixture-plugin", type: "module" }),
    );
    await writeFile(
      join(root, "state.js"),
      "export const values = new Map();\n",
    );
    const plugin = join(root, "plugin.js");
    await writeFile(
      plugin,
      `
      import { Type } from '@sinclair/typebox';
      import { values } from './state.js';
      export default function(pi) {
        pi.on('session_start', () => { values.clear(); globalThis.fixtureRole = process.env.FIXTURE_ROLE; });
        pi.on('session_shutdown', () => { values.clear(); globalThis.fixtureRole = 'cleared'; });
        pi.registerTool({ name:'probe_state', label:'Probe', description:'Test state',
          parameters:Type.Object({ value:Type.Optional(Type.String()) }),
          async execute(id, args) {
            if (args.value) values.set('value', args.value);
            const { getCurrentTools } = await import('@earendil-works/pi-ai/utils/transcript');
            if (getCurrentTools([]).length !== 0) throw new Error('Unexpected transcript tools');
            return { content:[{type:'text',text:(values.get('value') ?? 'missing') + ':' + globalThis.fixtureRole}],details:{} };
          }
        });
      }
    `,
    );
    const script = join(root, "role-session.mjs");
    const runtimeRoot = new URL("../../dist/", import.meta.url).href;
    await writeFile(
      script,
      `
      import { pathToFileURL } from 'node:url';
      import { createResearchSession } from ${JSON.stringify(runtimeRoot + "pi/session.js")};
      import { setHostModules } from ${JSON.stringify(runtimeRoot + "pi/host-modules.js")};
      import { mergeConfig } from ${JSON.stringify(runtimeRoot + "config/index.js")};
      let handle;
      async function execute(message) {
        if (message.type === 'start') {
          const modules = {};
          for (const [name, path] of Object.entries(message.aliases)) modules[name] = await import(pathToFileURL(path));
          setHostModules({ modules, aliases:message.aliases });
          const { ModelRuntime } = modules['@earendil-works/pi-coding-agent'];
          const { fauxProvider, fauxAssistantMessage, fauxToolCall } = modules['@earendil-works/pi-ai'];
          const runtime = await ModelRuntime.create({ modelsPath:null,authPath:message.agentDir+'/auth.json',refreshOnCreate:false });
          const provider = fauxProvider({ provider:'fixture',models:[{id:'test',contextWindow:32768,maxTokens:4096}],tokensPerSecond:Infinity });
          provider.setResponses([
            fauxAssistantMessage(fauxToolCall('probe_state',{value:message.role}),{stopReason:'toolUse'}), fauxAssistantMessage('Stored'),
            fauxAssistantMessage(fauxToolCall('probe_state',{}),{stopReason:'toolUse'}), fauxAssistantMessage('Read')
          ]);
          runtime.registerNativeProvider(provider.provider);
          handle = await createResearchSession({ role:message.role,cwd:message.root,configRoot:message.root,agentDir:message.agentDir,modelRuntime:runtime,
            config:mergeConfig({roles:{[message.role]:{model:'fixture/test',thinkingLevel:'off'}}}).effective,
            initialPrompt:'Test',additionalExtensionPaths:[message.subagents,message.plugin] });
          await handle.promptWhenReady('Store state');
        } else if (message.type === 'read') await handle.promptWhenReady('Read preserved state');
        else if (message.type === 'stop') await handle.dispose();
        process.send({ type:'reply',id:message.id,messages:handle?.session.messages,pid:process.pid }, () => { if (message.type === 'stop') process.exit(0); });
      }
      process.on('message', message => execute(message).catch(error => process.send({type:'reply',id:message.id,error:error.stack || String(error)})));
    `,
    );
    let nextId = 0;
    const call = (child: ChildProcess, message: Record<string, unknown>) =>
      new Promise<{ messages: unknown[]; pid: number }>((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(
          () => finish(new Error("Role session fixture timed out")),
          20_000,
        );
        const receive = (response: {
          type: string;
          id: number;
          error?: string;
          messages: unknown[];
          pid: number;
        }) => {
          if (response.type !== "reply" || response.id !== id) return;
          finish(
            response.error ? new Error(response.error) : undefined,
            response,
          );
        };
        const exit = () =>
          finish(new Error("Role session exited before replying"));
        function finish(
          error?: Error,
          response?: { messages: unknown[]; pid: number },
        ) {
          clearTimeout(timeout);
          child.removeListener("message", receive);
          child.removeListener("exit", exit);
          if (error) reject(error);
          else resolve(response!);
        }
        child.on("message", receive);
        child.once("exit", exit);
        child.send({ ...message, id });
      });
    const roles: ChildProcess[] = [];
    for (const role of ["researcher", "worker", "reviewer"]) {
      const agentDir = join(root, role);
      await mkdir(agentDir);
      const child = fork(script, [], {
        execArgv: [],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { ...process.env, FIXTURE_ROLE: role },
      });
      children.add(child);
      roles.push(child);
      const response = await call(child, {
        type: "start",
        role,
        root,
        agentDir,
        plugin,
        subagents: subagentsPackagePath,
        aliases: getHostModules().aliases,
      });
      expect(JSON.stringify(response.messages)).toContain(role + ":" + role);
    }
    await call(roles[1]!, { type: "stop" });
    await call(roles[2]!, { type: "stop" });
    const response = await call(roles[0]!, { type: "read" });
    const results = response.messages.filter(
      (message: any) =>
        message.role === "toolResult" && message.toolName === "probe_state",
    );
    expect(JSON.stringify(results.at(-1))).toContain("researcher:researcher");
    await call(roles[0]!, { type: "stop" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);

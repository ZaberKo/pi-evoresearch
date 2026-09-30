import { getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  ModelRuntime,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  bindRuntime,
  captureRuntimeScope,
  hasRuntimeBinding,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import {
  createResearchSession,
  type ResearchSession,
} from "../support/research-session.js";
import { submitResearchInput } from "../../src/pi/ui.js";
import { mergeConfig } from "../../src/config/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it.each(["prompt", "continuation"] as const)(
  "external %s preserves concurrent role helper providers, tools and shell ownership",
  async (entry) => {
    const consoleMethods = {
      debug: console.debug,
      log: console.log,
      info: console.info,
      warn: console.warn,
      error: console.error,
    };
    const root = mkdtempSync(join(tmpdir(), "evo-role-scope-"));
    roots.push(root);
    const bridge = fileURLToPath(
      new URL("../../src/delegation/runtime-bridge.ts", import.meta.url),
    );
    const handles: ResearchSession[] = [];
    const unbinds: (() => void)[] = [];
    const observed: string[] = [];
    let entered = 0;
    let release!: () => void;
    let timeout: ReturnType<typeof setTimeout>;
    const bothChildren = new Promise<void>((resolve, reject) => {
      release = resolve;
      timeout = setTimeout(
        () =>
          reject(
            new Error("Concurrent helper bridge did not start both roles"),
          ),
        4000,
      );
    });
    // A failure before both children arrive should remain a normal assertion failure.
    void bothChildren.catch(() => {});
    try {
      const fixtures = await Promise.all(
        ["a", "b"].map(async (name) => {
          const cwd = join(root, name),
            agentDir = join(cwd, "agent");
          mkdirSync(agentDir, { recursive: true });
          mkdirSync(join(cwd, ".pi"));
          mkdirSync(join(cwd, ".pi", "agents"));
          writeFileSync(
            join(cwd, ".pi", "agents", "scope-probe.md"),
            `---\nname: scope-probe\ndescription: Inspect role scope\ntools: bash, scope_${name}\n---\nInspect the requested scope.\n`,
          );
          writeFileSync(
            join(cwd, ".pi", "settings.json"),
            JSON.stringify({ extensions: [bridge] }),
          );
          const fake = fauxProvider({
            provider: "faux",
            models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
            tokensPerSecond: Infinity,
          });
          fake.setResponses([
            fauxAssistantMessage(
              fauxToolCall("subagent", {
                task: "Inspect this role's research using the available scope and shell tools.",
                agent: "scope-probe",
                model: "faux/test",
                async: false,
              }),
              { stopReason: "toolUse" },
            ),
            async (context) => {
              const names =
                getCurrentTools(context.messages)?.map((tool) => tool.name) ??
                [];
              expect(names).toContain("scope_" + name);
              expect(names).not.toContain(
                "scope_" + (name === "a" ? "b" : "a"),
              );
              entered++;
              if (entered === 2) release();
              await bothChildren;
              return fauxAssistantMessage(
                fauxToolCall("bash", { command: "scope-probe" }),
                { stopReason: "toolUse" },
              );
            },
            (context) => {
              expect(JSON.stringify(context.messages)).toContain(
                "owned-shell-" + name,
              );
              expect(JSON.stringify(context.messages)).not.toContain(
                "owned-shell-" + (name === "a" ? "b" : "a"),
              );
              observed.push("helper-" + name);
              return fauxAssistantMessage("Verified helper " + name);
            },
            fauxAssistantMessage("Research " + name + " complete"),
          ]);
          const bindingName = "scope-test:" + name;
          unbinds.push(
            bindRuntime(bindingName, {
              providers: [fake.provider],
              queryTools: [
                {
                  name: "scope_" + name,
                  label: "Scope",
                  description: "Read current research",
                  parameters: Type.Object({}),
                  execute: async () => ({
                    content: [{ type: "text", text: name }],
                    details: {},
                  }),
                },
                createBashToolDefinition(cwd, {
                  operations: {
                    async exec(_command, actualCwd, options) {
                      expect(actualCwd).toBe(cwd);
                      observed.push("shell-" + name);
                      options.onData(Buffer.from("owned-shell-" + name));
                      return { exitCode: 0 };
                    },
                  },
                }) as unknown as ToolDefinition,
              ],
            }),
          );
          const runtime = await ModelRuntime.create({
            modelsPath: null,
            authPath: join(agentDir, "auth.json"),
            refreshOnCreate: false,
          });
          runtime.registerNativeProvider(fake.provider);
          const config = mergeConfig().effective;
          config.roles.worker = { model: "faux/test", thinkingLevel: "off" };
          const handle = await withRuntimeScope(bindingName, () =>
            createResearchSession({
              role: "worker",
              cwd,
              configRoot: cwd,
              agentDir,
              config,
              initialPrompt: "Research " + name,
              modelRuntime: runtime,
            }),
          );
          for (const method of [
            "prompt",
            "sendCustomMessage",
            "compact",
            "executeBash",
            "abort",
            "dispose",
          ])
            expect(Object.hasOwn(handle.session, method)).toBe(false);
          handles.push(handle);
          return { handle, fake, cwd, agentDir };
        }),
      );
      // Calls originate outside either role's ALS context, as actual host UI does.
      await Promise.all(
        fixtures.map(({ handle }) =>
          entry === "prompt"
            ? submitResearchInput(
                handle,
                "Delegate the scoped inspection.",
                "queue",
              )
            : handle.sendCustomMessage(
                {
                  customType: "test-external",
                  content: "Delegate the scoped inspection.",
                  display: true,
                },
                { triggerTurn: true },
              ),
        ),
      );
      expect(entered).toBe(2);
      expect(observed.sort()).toEqual([
        "helper-a",
        "helper-b",
        "shell-a",
        "shell-b",
      ]);
      expect(fixtures.map(({ fake }) => fake.state.callCount)).toEqual([4, 4]);
      expect(
        new Set(handles.map((handle) => handle.manager.getSessionId())).size,
      ).toBe(2);
      // An ordinary host loader must not acquire either managed research binding.
      const outside = new DefaultResourceLoader({
        cwd: fixtures[0]!.cwd,
        agentDir: fixtures[0]!.agentDir,
      });
      await outside.reload();
      expect(
        outside
          .getExtensions()
          .extensions.some(
            (extension) =>
              extension.tools.has("scope_a") || extension.tools.has("scope_b"),
          ),
      ).toBe(false);
    } finally {
      clearTimeout(timeout!);
      release();
      await Promise.allSettled(handles.map((handle) => handle.dispose()));
      for (const unbind of unbinds) unbind();
      for (const [name, method] of Object.entries(consoleMethods))
        expect(console[name as keyof typeof consoleMethods]).toBe(method);
    }
  },
  20000,
);

it("an unscoped capture clears an incoming role identity across async work", async () => {
  const outside = captureRuntimeScope();
  const unbind = bindRuntime("incoming-role", {
    providers: [],
    queryTools: [],
  });
  try {
    await withRuntimeScope("incoming-role", async () => {
      expect(hasRuntimeBinding()).toBe(true);
      await outside(async () => {
        expect(hasRuntimeBinding()).toBe(false);
        await Promise.resolve();
        expect(hasRuntimeBinding()).toBe(false);
      });
      expect(hasRuntimeBinding()).toBe(true);
    });
  } finally {
    unbind();
  }
});

it("external model sync and disposal run plugin lifecycle hooks in the owning role scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-scope-lifecycle-"));
  roots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const fake = fauxProvider({
    provider: "faux",
    models: ["a", "b"].map((id) => ({
      id,
      contextWindow: 64000,
      maxTokens: 2048,
    })),
  });
  runtime.registerNativeProvider(fake.provider);
  const observations: [string, boolean][] = [];
  const unbind = bindRuntime("lifecycle-owner", {
    providers: [],
    queryTools: [],
  });
  const model = "faux/a";
  let handle: ResearchSession | undefined;
  try {
    handle = await withRuntimeScope("lifecycle-owner", () =>
      createResearchSession({
        role: "worker",
        cwd: root,
        configRoot: root,
        agentDir,
        config: mergeConfig().effective,
        modelDefaults: { model, thinkingLevel: "off" },
        initialPrompt: "Inspect scope",
        modelRuntime: runtime,
        extensionFactories: [
          (pi) => {
            pi.on("model_select", () => {
              observations.push(["model", hasRuntimeBinding()]);
            });
            pi.on("session_shutdown", () => {
              observations.push(["shutdown", hasRuntimeBinding()]);
            });
          },
        ],
      }),
    );
    expect(hasRuntimeBinding()).toBe(false);
    await handle.runInScope(() =>
      handle!.session.setModel(runtime.getModel("faux", "b")!),
    );
    await handle.dispose();
    expect(observations).toEqual([
      ["model", true],
      ["shutdown", true],
    ]);
    expect(hasRuntimeBinding()).toBe(false);
  } finally {
    await handle?.dispose();
    unbind();
  }
});

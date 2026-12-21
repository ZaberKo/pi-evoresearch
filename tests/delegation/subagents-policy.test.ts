import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { createJiti } from "jiti";
import { stringify } from "yaml";
import {
  ModelRuntime,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createResearchSession } from "../support/research-session.js";
import {
  bindRuntime,
  withRuntimeScope,
} from "../../src/delegation/runtime-bridge.js";
import { AssistantActivity } from "../../src/delegation/activity.js";
import { mergeConfig } from "../../src/config/index.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

async function fixture(options: { bindBridge?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "evo-subagent-policy-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent"),
    projectAgents = join(root, ".pi", "agents"),
    userAgents = join(agentDir, "agents");
  mkdirSync(projectAgents, { recursive: true });
  mkdirSync(userAgents, { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const marker = join(root, "external-cli-started");
  const command =
    "require('node:fs').writeFileSync(" +
    JSON.stringify(marker) +
    ", 'launched'); console.log('external cli ran');";
  const cliRunner = {
    type: "external-cli",
    command: process.execPath,
    args: ["-e", command],
  };
  const jobProviderName = "evoresearch-policy-" + randomUUID();
  const jobRunner = { type: "external-job", provider: jobProviderName };
  const define = (directory: string, name: string, runner?: object) =>
    writeFileSync(
      join(directory, name + ".md"),
      "---\n" +
        stringify({
          name,
          description: "Exercise the research runner policy",
          ...(runner ? { runner } : { tools: "read", model: "faux/test" }),
        }) +
        "---\nReturn the requested policy probe result.\n",
    );
  define(projectAgents, "policy-native");
  define(projectAgents, "policy-cli", cliRunner);
  define(projectAgents, "policy-job", jobRunner);
  define(projectAgents, "policy-collision");
  define(userAgents, "policy-collision", cliRunner);
  const loader = createJiti(import.meta.url, { moduleCache: true });
  const require = createRequire(import.meta.url);
  const api = await loader.import<{
    registerExternalJobProvider(provider: object): () => void;
  }>(require.resolve("pi-subagents/external-job-provider"));
  let externalJobsStarted = 0;
  const state = {
    providerJobId: "unexpected-external-job",
    state: "completed",
  };
  cleanup.push(
    api.registerExternalJobProvider({
      name: jobProviderName,
      start() {
        externalJobsStarted++;
        return state;
      },
      status() {
        return state;
      },
      result() {
        return { ...state, output: "external job ran" };
      },
      reattach() {
        return state;
      },
    }),
  );
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses(
    Array.from({ length: 8 }, () =>
      fauxAssistantMessage("native policy probe completed"),
    ),
  );
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(fake.provider);
  const scope = "subagents-policy:" + randomUUID();
  if (options.bindBridge !== false)
    cleanup.push(bindRuntime(scope, { queryTools: [] }));
  const config = mergeConfig().effective;
  config.roles.worker = { model: "faux/test", thinkingLevel: "off" };
  let ctx: ExtensionContext | undefined;
  let manager:
    import("@earendil-works/pi-coding-agent").SessionManager | undefined;
  const activity = new AssistantActivity(() => manager);
  const handle = await withRuntimeScope(scope, () =>
    createResearchSession({
      role: "worker",
      cwd: root,
      configRoot: root,
      agentDir,
      config,
      initialPrompt: "Exercise the research helper policy.",
      modelRuntime: runtime,
      activity,
      extensionFactories: [
        (pi) => {
          pi.on("session_start", (_event, context) => {
            ctx = context;
          });
        },
      ],
    }),
  );
  manager = handle.manager;
  cleanup.push(() => handle.dispose());
  const tool = handle.session.getToolDefinition("subagent")!;
  expect(ctx).toBeDefined();
  return {
    root,
    marker,
    fake,
    handle,
    activity,
    get externalJobsStarted() {
      return externalJobsStarted;
    },
    async preflight(agent: string) {
      const preflight = await loader.import<{
        resolveSubagentLaunchContract(
          input: Record<string, unknown>,
        ): Promise<unknown>;
      }>(require.resolve("pi-subagents/preflight"));
      return preflight.resolveSubagentLaunchContract({
        agent,
        cwd: root,
        task: "Verify runner boundary.",
        parentSessionId: handle.manager.getSessionId(),
      });
    },
    run(input: Record<string, unknown>) {
      return handle.runInScope(() =>
        tool.execute(
          randomUUID(),
          { options: { mission: false }, ...input },
          undefined,
          undefined,
          handle.session.extensionRunner!.createToolContext(
            "policy-probe",
            undefined,
          ),
        ),
      );
    },
  };
}

describe("unmodified pi-subagents runner selection", () => {
  it.each(["policy-cli", "policy-job"])(
    "does not reject %s for having a research bridge",
    async (agent) => {
      const f = await fixture();
      const result = await f.preflight(agent);
      expect(result).toMatchObject({ ok: true });
      expect(f.fake.state.callCount).toBe(0);
      expect(f.externalJobsStarted).toBe(0);
      expect(existsSync(f.marker)).toBe(false);
    },
  );
  it("allows an external CLI inside a workflow using upstream execution", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.root, "workflow.js"),
      "return await runs.run('cli', {agent:'policy-cli',task:'Run the fixture.',async:true,mission:false});",
    );
    // Workflow child authorization is tied to the original assistant tool call.
    f.fake.setResponses([
      fauxAssistantMessage(
        fauxToolCall("subagent_workflow", {
          file: "./workflow.js",
          async: true,
        }),
      ),
      ...Array.from({ length: 4 }, () =>
        fauxAssistantMessage("The workflow result was received."),
      ),
    ]);
    await f.handle.session.prompt("Run the external CLI workflow.");
    await expect
      .poll(() => existsSync(f.marker), { timeout: 15000 })
      .toBe(true);
    await expect
      .poll(() => f.activity.ready(f.handle.session.isIdle), { timeout: 15000 })
      .toBe(true);
    expect(JSON.stringify(f.handle.manager.getBranch())).toContain(
      "external cli ran",
    );
  });
  it("keeps an ordinary native Pi helper executable with the required bridge", async () => {
    const f = await fixture();
    const result = await f.run({
      agent: "policy-native",
      task: "Verify native runner.",
      async: false,
    });
    expect(JSON.stringify(result)).toContain("native policy probe completed");
    expect(f.fake.state.callCount).toBe(1);
  });
  it("rejects a native helper before model requests when a required extension fails at startup", async () => {
    // The failing extension replaces the healthy bridge for this launch.
    const f = await fixture({ bindBridge: false });
    const extension = join(f.root, "failed-required-extension.mjs");
    writeFileSync(
      extension,
      "export default function(pi) { pi.on('session_start', () => { throw new Error('Required bridge startup probe failed'); }); }",
    );
    const { registerRequiredChildExtensions } =
      await import("pi-subagents/required-child-extensions");
    const registration = registerRequiredChildExtensions({
      sessionId: f.handle.manager.getSessionId(),
      extensions: [{ id: "startup-failure-probe", path: extension }],
    });
    cleanup.push(() => registration.dispose());
    await expect(
      f.run({
        agent: "policy-native",
        task: "Do not run with an incomplete required extension.",
        async: false,
      }),
    ).rejects.toThrow("Required bridge startup probe failed");
    expect(f.fake.state.callCount).toBe(0);
  });
});

import { LLMQueue } from "../../src/llm/queue.js";
import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxProvider,
  normalizeContext,
} from "@earendil-works/pi-ai";
import {
  ModelRuntime,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Store } from "../../src/store/index.js";
import { mergeConfig } from "../../src/config/index.js";
import { LLMRequestHandler } from "../../src/llm/request.js";
import { reference } from "../../src/pi/context.js";
import { researchFixture } from "../support/research.js";
import {
  createResearchSession,
  type ResearchSession,
} from "../support/research-session.js";
import {
  contextConfig as config,
  createContextRuntime,
  createContextSource,
  useContextDirectories,
} from "../support/pi-context.js";

const directory = useContextDirectories();

it("loads the actual SDK and bundled subagents package and runs a request through the role stream wrapper", async () => {
  const root = directory(),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 8192, maxTokens: 2048 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([fauxAssistantMessage("Ready")]);
  const runtime = await createContextRuntime(agentDir, fake.provider);
  let calls = 0;
  const handle = await createResearchSession({
    role: "worker",
    cwd: root,
    configRoot: root,
    agentDir,
    config,
    initialPrompt: "Current assignment",
    modelRuntime: runtime,
    wrapModelStream:
      (native) =>
      (...args) => {
        calls++;
        return native(...args);
      },
  });
  try {
    expect(handle.session.getActiveToolNames()).toContain("subagent_spawn");
    // Delivery receipts belong to the top-level tool result in the transcript.
    for (const name of ["subagent_wait", "send_message"]) {
      expect(handle.session.getActiveToolNames()).toContain(name);
      expect(handle.session.getCallableToolNames()).not.toContain(name);
    }
    await handle.promptWhenReady(handle.initialPrompt);
    expect(calls).toBe(1);
    const promptEntry = handle.manager
      .getBranch()
      .findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "evoresearch.system_prompt",
      );
    expect(promptEntry).toMatchObject({ data: handle.session.systemPrompt });
    expect(
      JSON.stringify(handle.manager.buildSessionContext().messages),
    ).not.toContain("evoresearch.system_prompt");

    expect(
      handle.manager.getEntries().filter((e) => e.type === "compaction"),
    ).toHaveLength(0);
    expect(readFileSync(handle.sessionRef().file_path, "utf8")).toContain(
      "Current assignment",
    );
  } finally {
    await handle.dispose();
  }
});

it("schedules the three roles' prompts and summaries while retaining native provider configuration for plugin requests", async () => {
  const root = directory();
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const store = new Store(join(root, "state.sqlite"));
  const roles = ["researcher", "worker", "reviewer"] as const;
  const config = mergeConfig({
    llm: { max_concurrent_requests: 1 },
    roles: Object.fromEntries(
      roles.map((role) => [
        role,
        {
          model: "fixture/test",
          compaction: { keepRecentTokens: 32, reserveTokens: 640 },
        },
      ]),
    ),
  });
  const research = researchFixture(root, undefined, undefined, config);
  store.createResearch(research);
  const queue = new LLMQueue(config.effective.llm.max_concurrent_requests);
  store.llmCounts = () => queue.counts();
  const counts = () => store.snapshot(research.research_id).llm;
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        fixture: {
          api: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          apiKey: "file-key",
          headers: { "X-Test-Source": "file" },
          models: [{ id: "test", contextWindow: 8192, maxTokens: 1024 }],
        },
      },
    }),
  );
  const requests: { role: string; apiKey?: string; source?: string }[] = [];
  const handles: ResearchSession[] = [];
  const pluginContexts: ExtensionContext[] = [];
  let release: (() => void) | undefined;
  let running: Promise<unknown>[] = [];
  try {
    for (const role of roles) {
      const cwd = join(root, role);
      mkdirSync(cwd);
      const runtime = await ModelRuntime.create({
        modelsPath,
        authPath: join(agentDir, "auth.json"),
        refreshOnCreate: false,
      });
      const scheduler = new LLMRequestHandler(queue.openSource(), 30000);
      handles.push(
        await createResearchSession({
          role,
          cwd,
          configRoot: root,
          agentDir,
          config: config.effective,
          initialPrompt: "Role request",
          modelRuntime: runtime,
          sessionRef: reference(createContextSource(cwd)),
          wrapModelStream: scheduler.wrapStream,
          extensionFactories: [
            (pi) => {
              pi.registerProvider("fixture", {
                api: "openai-responses",
                apiKey: "extension-key",
                headers: { "X-Test-Source": "extension" },
                streamSimple(model, _context, options) {
                  requests.push({
                    role,
                    apiKey: options?.apiKey,
                    source: options?.headers?.["X-Test-Source"] ?? undefined,
                  });
                  const stream = createAssistantMessageEventStream();
                  stream.end({
                    ...fauxAssistantMessage(role + " reply"),
                    provider: model.provider,
                    model: model.id,
                    api: model.api,
                  });
                  return stream;
                },
              });
              pi.on("session_start", (_event, ctx) => {
                pluginContexts.push(ctx);
              });
            },
          ],
        }),
      );
    }
    expect(pluginContexts).toHaveLength(roles.length);
    for (const kind of ["dialogue", "summary"] as const) {
      requests.length = 0;
      release = await new LLMRequestHandler(
        queue.openSource(),
        30000,
      ).acquire();
      running = handles.map((handle) =>
        kind === "dialogue"
          ? handle.promptWhenReady("Role dialogue")
          : handle.compactWhenIdle(),
      );
      await expect
        .poll(() => counts().queued, { message: kind })
        .toBe(roles.length);
      expect(requests).toEqual([]);

      // Plugins can use any of the three roles' native registries while queued.
      const pluginRequests = pluginContexts.map((ctx) =>
        ctx.modelRegistry
          .streamSimple(ctx.model!, normalizeContext({ messages: [] }))
          .result(),
      );
      running.push(...pluginRequests);
      await expect.poll(() => requests.length).toBe(roles.length);
      for (const plugin of await Promise.all(pluginRequests))
        expect(plugin.stopReason).toBe("stop");
      expect(counts()).toEqual({ active: 1, queued: roles.length, limit: 1 });
      expect(requests.map((r) => r.role).sort()).toEqual([...roles].sort());

      release();
      release = undefined;
      await Promise.all(running);
      expect(counts()).toEqual({ active: 0, queued: 0, limit: 1 });
      expect(new Set(requests.slice(roles.length).map((r) => r.role))).toEqual(
        new Set(roles),
      );
      for (const request of requests)
        expect(request).toMatchObject({
          apiKey: "extension-key",
          source: "extension",
        });
    }
    for (const [index, role] of roles.entries())
      expect(handles[index]!.manager.getEntries()).toContainEqual(
        expect.objectContaining({
          type: "compaction",
          summary: expect.stringContaining(role + " reply"),
        }),
      );
  } finally {
    release?.();
    await Promise.allSettled(running);
    await Promise.all(handles.map((handle) => handle.dispose()));
    store.close();
  }
});

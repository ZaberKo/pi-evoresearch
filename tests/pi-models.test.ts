import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { mergeConfig } from "../src/config/index.js";
import {
  createResearchSession,
  type ResearchSession,
} from "./support/research-session.js";
import type { Role, RoleConfig } from "../src/protocol/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "evo-pi-models-")),
    agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const requests: {
    model: string;
    reasoning?: string;
    auth?: string;
    header?: string;
    messages: unknown[];
  }[] = [];
  let issueTool = false;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push({
      model: body.model,
      reasoning: body.reasoning_effort,
      auth: req.headers.authorization,
      header: req.headers["x-fixture"] as string,
      messages: body.messages,
    });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, finish_reason: string | null) =>
      "data: " +
      JSON.stringify({
        id: "fixture-response",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      "\n\n";
    if (issueTool) {
      issueTool = false;
      res.write(
        chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "switch-call",
                type: "function",
                function: { name: "switch_host", arguments: "{}" },
              },
            ],
          },
          null,
        ),
      );
      res.write(chunk({}, "tool_calls"));
    } else {
      res.write(
        chunk(
          { role: "assistant", content: "Observed result and summary." },
          null,
        ),
      );
      res.write(chunk({}, "stop"));
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        configured: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          headers: { "X-Fixture": "pi-model-config" },
          models: ["a", "b", "explicit"].map((id) => ({
            id,
            reasoning: true,
            // Leave room for upstream tool descriptions so model tests do not
            // accidentally trigger an unrelated automatic compaction.
            contextWindow: id === "b" ? 65536 : 32768,
            maxTokens: 1024,
          })),
        },
      },
    }),
  );
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({
      configured: { type: "api_key", key: "fixture-only-key" },
    }),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "configured",
      defaultModel: "a",
      defaultThinkingLevel: "off",
    }),
  );
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });
  const config = mergeConfig().effective;
  config.roles.researcher.compaction = {
    reserveTokens: 640,
    keepRecentTokens: 64,
  };
  config.roles.worker.inheritance_summary_tokens = 512;
  let defaults: RoleConfig | undefined;
  async function session(
    role: Role = "worker",
    explicit: RoleConfig = {},
    tools = false,
  ) {
    const chosen = structuredClone(config);
    chosen.roles[role] = { ...chosen.roles[role], ...explicit };
    const handle = await createResearchSession({
      role,
      cwd: root,
      configRoot: root,
      agentDir,
      config: chosen,
      initialPrompt: "Current research task",
      modelDefaults: () => defaults,
      factsPrompt: "worker=abc loss=0.123456789",
      customTools: tools
        ? [
            {
              name: "switch_host",
              label: "Switch host",
              description: "Test model selection during a tool.",
              parameters: Type.Object({}),
              async execute() {
                defaults = { model: "configured/b", thinkingLevel: "high" };
                return {
                  content: [{ type: "text" as const, text: "Host selected b" }],
                  details: {},
                };
              },
            },
          ]
        : undefined,
    });
    cleanup.push(() => handle.dispose());
    return handle;
  }
  return {
    root,
    agentDir,
    requests,
    session,
    setDefaults: (value: RoleConfig) => {
      defaults = value;
    },
    requestTool: () => {
      issueTool = true;
    },
  };
}

it("uses Pi settings, models.json endpoint/headers and auth.json through the real HTTP provider", async () => {
  const f = await fixture(),
    handle = await f.session();
  await handle.session.prompt("Check configured API.");
  expect(handle.session.model).toMatchObject({ provider: "configured", id: "a" });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({
    model: "a",
    auth: "Bearer fixture-only-key",
    header: "pi-model-config",
  });
  expect(readFileSync(join(f.agentDir, "settings.json"), "utf8")).toContain(
    '"defaultModel":"a"',
  );
});
it.each(["researcher", "worker", "reviewer"] as const)(
  "switches the unconfigured %s at the next LLM turn, including within a tool loop",
  async (role) => {
    const f = await fixture(),
      handle = await f.session(role, {}, true);
    f.requestTool();
    await handle.session.prompt("Use the test tool, then report.");
    expect(f.requests.map((r) => r.model)).toEqual(["a", "b"]);
    expect(handle.session.thinkingLevel).toBe("high");
    expect(
      handle.manager
        .getBranch()
        .filter((e) => e.type === "model_change")
        .at(-1),
    ).toMatchObject({ provider: "configured", modelId: "b" });
    expect(
      JSON.parse(readFileSync(join(f.agentDir, "settings.json"), "utf8"))
        .defaultModel,
    ).toBe("a");
  },
);
it.each(["researcher", "worker", "reviewer"] as const)(
  "keeps explicit model/thinking overrides for %s",
  async (role) => {
    const f = await fixture();
    f.setDefaults({ model: "configured/a", thinkingLevel: "high" });
    const handle = await f.session(role, {
      model: "configured/explicit",
      thinkingLevel: "off",
    });
    await handle.session.prompt("First response.");
    f.setDefaults({ model: "configured/b", thinkingLevel: "medium" });
    await handle.sendCustomMessage(
      { customType: "test", content: "Second response.", display: true },
      { triggerTurn: true },
    );
    expect(f.requests.map((r) => r.model)).toEqual(["explicit", "explicit"]);
    expect(handle.session.thinkingLevel).toBe("off");
  },
);
it("uses the newly selected model and its native per-model compaction budget", async () => {
  const f = await fixture(),
    handle = await f.session("researcher", {
      compaction: {
        reserveTokens: 640,
        keepRecentTokens: 64,
        modelOverrides: { "configured/b": { reserveTokens: 1000 } },
      },
    });
  await handle.session.prompt("Earlier evidence ".repeat(300));
  await handle.session.prompt("Recent request");
  f.setDefaults({ model: "configured/b", thinkingLevel: "high" });
  await handle.compactWhenIdle();
  expect(f.requests.map((r) => r.model)).toEqual(["a", "a", "b"]);
  expect(f.requests.at(-1)!.reasoning).toBe("high");
  expect(
    handle.session.settingsManager.getCompactionReserveTokens(
      handle.session.model,
    ),
  ).toBe(1000);
  expect(
    JSON.stringify(handle.manager.buildSessionContext().messages),
  ).toContain("loss=0.123456789");
});
it("rejects an unavailable selected model without silently calling another provider", async () => {
  const f = await fixture(),
    handle = await f.session();
  f.setDefaults({ model: "configured/missing" });
  await expect(
    handle.sendCustomMessage(
      { customType: "test", content: "Never send", display: true },
      { triggerTurn: true },
    ),
  ).rejects.toThrow("unavailable");
  expect(f.requests).toHaveLength(0);
  expect(handle.session.model).toMatchObject({ provider: "configured", id: "a" });
});

it("starts from the current host selection even when Pi persisted settings name another model", async () => {
  const f = await fixture();
  f.setDefaults({ model: "configured/b", thinkingLevel: "off" });
  const handle = await f.session();
  await handle.session.prompt("Use current TUI selection.");
  expect(f.requests.map((r) => r.model)).toEqual(["b"]);
});
it.each([
  { model: "configured/explicit" },
  { thinkingLevel: "off" },
] as RoleConfig[])(
  "inherits only fields not explicitly configured: %j",
  async (explicit) => {
    const f = await fixture();
    f.setDefaults({ model: "configured/a", thinkingLevel: "high" });
    const handle = await f.session("worker", explicit);
    await handle.session.prompt("Before switch");
    f.setDefaults({ model: "configured/b", thinkingLevel: "off" });
    await handle.sendCustomMessage(
      { customType: "test", content: "After switch", display: true },
      { triggerTurn: true },
    );
    expect(f.requests.at(-1)!.model).toBe(explicit.model ? "explicit" : "b");
    expect(handle.session.thinkingLevel).toBe("off");
  },
);

it("preserves project settings and framework compact budgets across native settings saves", async () => {
  const f = await fixture();
  mkdirSync(join(f.root, ".pi"));
  const projectPath = join(f.root, ".pi", "settings.json");
  const projectText = JSON.stringify({
    retry: { maxRetries: 7, baseDelayMs: 17 },
    compaction: { enabled: false, keepRecentTokens: 19 },
    modelThinkingLevels: { "configured/a": "high" },
  });
  writeFileSync(projectPath, projectText);
  const globalText = readFileSync(join(f.agentDir, "settings.json"), "utf8");
  const worker = await f.session("worker");
  expect(worker.session.thinkingLevel).toBe("high");
  worker.session.settingsManager.setHideThinkingBlock(true);
  await worker.session.settingsManager.flush();
  expect(worker.session.settingsManager.getRetrySettings().maxRetries).toBe(7);
  expect(worker.session.settingsManager.getCompactionEnabled()).toBe(false);

  const researcher = await f.session("researcher");
  f.setDefaults({ model: "configured/b", thinkingLevel: "off" });
  await researcher.syncModel();
  const expectedReserve = 640;
  researcher.session.settingsManager.setHideThinkingBlock(true);
  researcher.session.settingsManager.setDefaultThinkingLevel("low");
  await researcher.session.settingsManager.flush();
  expect(researcher.session.settingsManager.getRetrySettings()).toMatchObject({
    maxRetries: 7,
    baseDelayMs: 17,
  });
  expect(researcher.session.settingsManager.getCompactionEnabled()).toBe(false);
  expect(researcher.session.settingsManager.getCompactionReserveTokens()).toBe(
    expectedReserve,
  );
  await researcher.session.settingsManager.reload();
  expect(researcher.session.settingsManager.getCompactionReserveTokens()).toBe(
    expectedReserve,
  );
  expect(readFileSync(projectPath, "utf8")).toBe(projectText);
  expect(readFileSync(join(f.agentDir, "settings.json"), "utf8")).toBe(
    globalText,
  );
});

it("lets native Pi recover a stale saved model default while rejecting a stale explicit role choice", async () => {
  const f = await fixture();
  const path = join(f.agentDir, "settings.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...saved, defaultModel: "missing" }));
  const handle = await f.session();
  expect(handle.session.model?.provider).toBe("configured");
  expect(["a", "b", "explicit"]).toContain(handle.session.model?.id);
  await expect(
    f.session("worker", { model: "configured/missing" }),
  ).rejects.toThrow("not in the Pi model catalog");
});

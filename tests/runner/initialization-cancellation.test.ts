import { runtimeFixture } from "../support/runtime.js";
import { writeRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { expect, it, vi } from "vitest";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { SessionRef } from "../../src/protocol/index.js";
import { reference, readRecordedSession } from "../../src/pi/context.js";
import { runRole } from "../../src/runner/main.js";
import * as sessions from "../../src/pi/session.js";
import { researcherContextKey } from "../../src/supervisor/researcher-context.js";
import { supervisorFixture } from "../support/supervisor.js";
import {
  createContextRuntime,
  createContextSource,
} from "../support/pi-context.js";
import { subagentsPackagePath } from "../support/research-session.js";

it("publishes initialization diagnostics after the owning role was cancelled", async () => {
  const f = await supervisorFixture();
  await mkdir(f.s.directory, { recursive: true });
  const agentDir = join(f.root, "agent");
  const source = reference(createContextSource(f.s.directory));
  f.store.mutate(f.s.research_id, "model_fixture", (m) => {
    m.research.config.effective.roles.researcher = {
      model: "faux/test",
      thinkingLevel: "off",
      compaction: { reserveTokens: 640, keepRecentTokens: 64 },
    };
  });
  f.store.setMetadata(researcherContextKey(f.s.research_id), {
    request_id: "reload",
    kind: "reload",
    source,
  });
  const token = f.store.issueToken(f.s.research_id, "researcher");
  writeRoleRuntime(f.store, f.s.research_id, "researcher", {
    ...runtimeFixture("researcher"),
    token,
    nonce: "cancelled-init",
  });
  const fake = fauxProvider({
    provider: "faux",
    models: [{ id: "test", contextWindow: 32768, maxTokens: 4096 }],
    tokensPerSecond: Infinity,
  });
  fake.setResponses([
    fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Billed initialization failure",
    }),
  ]);
  const runtime = await createContextRuntime(agentDir, fake.provider);
  const controller = new AbortController();
  const stream = runtime.streamSimple.bind(runtime);
  vi.spyOn(runtime, "streamSimple").mockImplementation((...args) => {
    const response = stream(...args);
    void response.result().then(() => controller.abort());
    return response;
  });
  const create = sessions.createResearchSession;
  vi.spyOn(sessions, "createResearchSession").mockImplementation((options) =>
    create({ ...options, additionalExtensionPaths: [subagentsPackagePath] }),
  );
  const recorded: SessionRef[] = [];
  const methods: string[] = [];
  try {
    await expect(
      runRole({
        async submit(_id, method, input) {
          methods.push(method);
          if (method === "llm_acquire") return true;
          const args = input as {
            initialization_failed?: boolean;
            session: SessionRef;
          };
          if (method === "session" && args.initialization_failed) {
            expect(controller.signal.aborted).toBe(true);
            recorded.push(args.session);
          }
          return {};
        },
        role: "researcher",
        researchId: f.s.research_id,
        dbPath: f.store.path,
        token,
        nonce: "cancelled-init",
        modelRuntime: runtime,
        agentDir,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Billed initialization failure"),
      cause: { name: "AbortError" },
    });
    expect(methods).not.toContain("api_error");
    expect(methods).toContain("llm_release");
    expect(recorded).toHaveLength(1);
    const { manager } = readRecordedSession(recorded[0]!, f.s.directory);
    const usage = manager.getEntries().find((entry) => entry.type === "usage");
    expect(usage).toMatchObject({ kind: "research_summary" });
    expect(usage?.type === "usage" && usage.usage.input).toBeGreaterThan(0);
  } finally {
    controller.abort();
  }
});

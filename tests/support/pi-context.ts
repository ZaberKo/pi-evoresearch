import { afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FrameworkConfig } from "../../src/protocol/index.js";

/** Each suite owns its directories; cleanup does not depend on other suites. */
export function useContextDirectories(prefix = "evoresearch-context-") {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });
  return () => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  };
}

export const contextConfig: FrameworkConfig = {
  dashboard_ip: "127.0.0.1",
  dashboard_port: 0,
  dashboard_tls: null,
  llm: { max_concurrent_requests: 2, request_timeout_seconds: 30 },
  roles: {
    researcher: {
      model: "faux/test",
      thinkingLevel: "off",
      compaction: { reserveTokens: 640, keepRecentTokens: 64 },
    },
    worker: {
      model: "faux/test",
      thinkingLevel: "off",
      inheritance_summary_tokens: 512,
    },
    reviewer: { model: "faux/test", thinkingLevel: "off" },
  },
};

/** A fixed, closed dialogue with enough early history to exercise compaction. */
export function createContextSource(cwd: string) {
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Initial research discussion " + "early ".repeat(200),
    timestamp: Date.now(),
  });
  manager.appendMessage(
    fauxAssistantMessage("Earlier decision " + "evidence ".repeat(200)),
  );
  manager.appendMessage({
    role: "user",
    content: "Recent important discussion",
    timestamp: Date.now(),
  });
  manager.appendMessage(
    fauxAssistantMessage("Recent decision retained verbatim"),
  );
  return manager;
}

/** Keep models and responses explicit in tests while sharing SDK initialization. */
export async function createContextRuntime(
  agentDir: string,
  provider: Parameters<ModelRuntime["registerNativeProvider"]>[0],
) {
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(agentDir, "auth.json"),
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(provider);
  return runtime;
}

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { taskPrompt } from "../../src/manager.js";
import type { Info } from "../../src/runtime-types.js";
import type { PanelManager } from "../../src/ui.js";

export const leadUpdate =
  "Both clients start a fetch before the cache is populated. I’m testing a shared pending request per key.";

export function previewAssignment(description: string) {
  return description + ". Report the evidence and any open questions.";
}

// This fixture only implements the data the real panel can read or change.
// No model, file, or process is attached to any of the simulated tasks.
export function previewTasks(includeHistory = false): PanelManager {
  const rootId = "root42";
  const agents: Info[] = [];
  const logs = new Map<string, SessionManager>();
  const now = Date.now();
  function add(
    id: string,
    parent_id: string,
    agent_type: string,
    status: Info["status"],
    description: string,
    elapsed: number,
    tokens: number,
    result: string,
    finishedAgo = 0,
  ) {
    const log = SessionManager.inMemory();
    const info: Info = {
      id,
      parent_id,
      agent_type,
      status,
      description,
      session_id: log.getSessionId(),
      cwd: process.cwd(),
      model:
        agent_type === "reviewer"
          ? "anthropic/claude-opus-4-6"
          : agent_type === "explorer"
            ? "openai/gpt-6-luna"
            : "openai/gpt-6.2-sol",
      effort: agent_type === "reviewer" ? "high" : "medium",
      tokens,
      result: status === "idle" ? result : undefined,
      started: now - (elapsed + finishedAgo) * 1000,
      ended: status === "running" ? undefined : now - finishedAgo * 1000,
    };
    agents.push(info);
    logs.set(id, log);
    log.appendMessage({
      role: "user",
      content: taskPrompt(info, previewAssignment(description)),
      timestamp: info.started,
    });
    log.appendMessage(fauxAssistantMessage(result));
    return log;
  }
  if (includeHistory) {
    const topics = [
      "cache invalidation",
      "retry policies",
      "cold starts",
      "stale reads",
      "eviction order",
      "concurrent writes",
      "key normalization",
      "timeout handling",
    ];
    const scopes = [
      "local storage",
      "the shared cache",
      "the API client",
      "batch requests",
      "offline mode",
      "the test harness",
      "the read replica",
      "the write queue",
    ];
    let index = 0;
    for (const scope of scopes) {
      for (const topic of topics) {
        const id = "old" + String(index).padStart(3, "0");
        add(
          id,
          rootId,
          "explorer",
          "idle",
          `Check ${topic} in ${scope}`,
          25 + (index % 15),
          2500 + index * 112,
          `The baseline tests cover ${topic} in ${scope}.`,
          200 + (topics.length * scopes.length - index) * 60,
        );
        index++;
      }
    }
  }
  const lead = add(
    "a7xm2q",
    rootId,
    "general",
    "running",
    "Fix duplicate cache writes",
    83,
    12460,
    "Two requests can miss the cache before either has written a result. I’ll trace the write path and check whether the existing tests cover this race.",
  );
  const read = fauxToolCall("read", {
    path: "src/cache.ts",
    offset: 41,
    limit: 9,
  });
  lead.appendMessage(fauxAssistantMessage(read, { stopReason: "toolUse" }));
  lead.appendMessage({
    role: "toolResult",
    toolName: read.name,
    toolCallId: read.id,
    isError: false,
    timestamp: now - 65000,
    content: [
      {
        type: "text",
        text: [
          "export async function load(key: string) {",
          "  const hit = cache.get(key);",
          "  if (hit) return hit;",
          "",
          "  const value = await fetchValue(key);",
          "  cache.set(key, value);",
          "  return value;",
          "}",
        ].join("\n"),
      },
    ],
  });
  lead.appendCustomMessageEntry(
    "subagent.message",
    "Message from root42:\nKeep the public API unchanged.",
    true,
  );
  lead.appendMessage(
    fauxAssistantMessage(
      "I’ll keep one pending request per key and clear it after either success or failure. The next check is whether two callers see the same error and a later retry succeeds.",
    ),
  );
  const update = fauxToolCall("send_message", {
    id: rootId,
    message: leadUpdate,
  });
  lead.appendMessage(fauxAssistantMessage(update, { stopReason: "toolUse" }));
  lead.appendMessage({
    role: "toolResult",
    toolName: update.name,
    toolCallId: update.id,
    isError: false,
    timestamp: now,
    content: [{ type: "text", text: `Message sent to ${rootId}.` }],
  });
  add(
    "b3k9vd",
    "a7xm2q",
    "explorer",
    "idle",
    "Trace concurrent cache misses",
    12,
    3560,
    "Both callers reach fetchValue before cache.set runs. There is no pending-request map in src/cache.ts.",
  );
  add(
    "cj8w61",
    "a7xm2q",
    "reviewer",
    "running",
    "Check cancellation and retry behavior",
    18,
    1920,
    "I’m checking what happens when one caller cancels and the second caller still needs the value.",
  );
  add(
    "d9q4hy",
    rootId,
    "fork",
    "running",
    "Reproduce the race with two clients",
    39,
    8610,
    "Both requests are waiting at the same barrier. I’ll release them together and check the write count.",
  );
  add(
    "ep57na",
    rootId,
    "reviewer",
    "idle",
    "Review the cache key format",
    51,
    4900,
    "The key includes the namespace and normalized path. I found no collisions in the examples.",
    100,
  );
  add(
    "f27zrb",
    rootId,
    "general",
    "failed",
    "Run integration tests",
    13,
    2156,
    "The test database refused the connection. No test cases ran.",
    100,
  );
  add(
    "g5v1tr",
    rootId,
    "explorer",
    "interrupted",
    "Inspect historical latency traces",
    32,
    3760,
    "The first spike coincides with a retry. The session ended before I could inspect the remaining traces.",
    100,
  );
  add(
    "hs29yp",
    rootId,
    "general",
    "stopped",
    "Benchmark the old cache implementation",
    47,
    3210,
    "Collected baseline timings for the first two workloads.",
    100,
  );
  return {
    rootId,
    all: () => agents,
    entries: (id) => logs.get(id)?.getBranch() ?? [],
    async stop(parent, id) {
      if (parent !== rootId)
        throw new Error("Only the preview root can stop tasks.");
      const subtree = new Set([id]);
      for (const agent of agents) {
        if (subtree.has(agent.parent_id)) subtree.add(agent.id);
        if (!subtree.has(agent.id)) continue;
        agent.status = "stopped";
        agent.ended ??= Date.now();
      }
    },
  };
}

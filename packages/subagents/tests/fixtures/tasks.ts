import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { taskPrompt } from "../../src/manager.js";
import type { Info } from "../../src/runtime-types.js";
import type { PanelManager } from "../../src/ui.js";

export const leadUpdate =
  "Both clients start a fetch before the cache is populated. I’m testing a shared pending request per key.";

export const raceUpdate = `**Reproduced the race** with two readers and a blocked fetch. Both calls used the same key.

1. Start the first read and pause it before the cache write.
2. Start a second read while the first is still waiting.
3. Release both reads and count the writes.

**Observed**

| Scenario | Fetches | Writes |
| --- | ---: | ---: |
| Sequential reads | 1 | 1 |
| Concurrent reads | 2 | 2 |
| With a shared request | 1 | 1 |

The shared request fixes duplicate writes, but a rejected promise must also be removed from the pending map. Otherwise every later request for that key inherits the same failure, even after the service has recovered.

I’ll verify that a retry starts a new fetch.`;

const keyReview = `**No key collisions found.** Both requests use the same namespace and normalized path. Changing the key format would hide the race rather than fix it.

**What I checked**

- Identical paths in two namespaces stay separate.
- A trailing slash normalizes to the same key.
- An empty query string does not create a second entry.

**Regression test**

\`\`\`ts
await Promise.all([load("a"), load("a")]);
expect(fetchValue).toHaveBeenCalledTimes(1);
expect(cache.set).toHaveBeenCalledTimes(1);
\`\`\`

Keep the key format unchanged. Test cancellation separately so that aborting one reader cannot cancel the other reader’s request.`;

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
  lead.appendCustomMessageEntry(
    "subagent.message",
    `Message from root42:\n${raceUpdate}`,
    true,
  );
  const checks = [
    [
      "simultaneous misses",
      "Block the first fetch until both clients are waiting.",
      "Both readers received the same value after a single write.",
    ],
    [
      "warm cache",
      "Read the same key again after the write completes.",
      "The third read hit the cache without starting another fetch.",
    ],
    [
      "independent keys",
      "Hold key A open and let key B finish first.",
      "B completed while A was still pending.",
    ],
    [
      "namespace isolation",
      "Use the same path in two different namespaces.",
      "Each namespace kept its own value.",
    ],
    [
      "shared failure",
      "Reject the fetch while two readers are waiting.",
      "Both callers received the original error. No value was cached.",
    ],
    [
      "retry after failure",
      "Retry the failed key before the next timer tick.",
      "The retry started a fresh fetch and populated the cache.",
    ],
    [
      "empty values",
      "Cache an empty string and read it twice.",
      "The second read returned the empty string without fetching again.",
    ],
    [
      "one cancelled reader",
      "Cancel the first reader while the second still needs the result.",
      "Only the cancelled reader received an abort error.",
    ],
    [
      "timeout cleanup",
      "Advance the test clock past the request deadline.",
      "The pending entry disappeared before the retry started.",
    ],
    [
      "late response",
      "Resolve the timed-out fetch after its replacement has finished.",
      "The late response did not overwrite the newer value.",
    ],
    [
      "invalidation",
      "Invalidate the key between the first read and the cache write.",
      "The next reader fetched a fresh value.",
    ],
    [
      "burst traffic",
      "Start 64 readers for one cold key in the same tick.",
      "All 64 readers completed with one fetch and one write.",
    ],
  ] as const;
  for (const [index, [name, plan, result]] of checks.entries()) {
    const test = fauxToolCall("bash", {
      command: `pnpm test cache -t "${name}"`,
    });
    lead.appendMessage(
      fauxAssistantMessage(`**Check ${index + 1}: ${name}**\n\n${plan}`),
    );
    lead.appendMessage(fauxAssistantMessage(test, { stopReason: "toolUse" }));
    lead.appendMessage({
      role: "toolResult",
      toolName: test.name,
      toolCallId: test.id,
      isError: false,
      timestamp: now,
      content: [
        {
          type: "text",
          text: `PASS  tests/cache.test.ts > ${name}\nTests  1 passed`,
        },
      ],
    });
    lead.appendMessage(fauxAssistantMessage(result));
  }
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
    keyReview,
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
    liveLeaf: (id) => logs.get(id)?.getLeafId(),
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

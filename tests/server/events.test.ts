import { useTestHttps } from "../support/https.js";
import { expect, it, vi } from "vitest";
import { httpFixture as fixture } from "../support/http-server.js";
import { ResearchUsageReader } from "../../src/server/research-usage.js";
import { emptyUsage } from "../../src/pi/usage.js";

useTestHttps();

it("streams lightweight research changes and independent LLM occupancy", async () => {
  const { store, service, server, headers } = await fixture();
  const controller = new AbortController();
  const response = await fetch(server.address + "/api/events?after=0", {
    headers,
    signal: controller.signal,
  });
  const reader = response.body!.getReader();
  let text = "";
  store.db
    .prepare(
      "INSERT INTO llm_requests(id,research_id,owner_pid,owner_start_identity,source,status,created_at) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "request",
      service.researchId,
      process.pid,
      "start",
      "researcher",
      "active",
      Date.now(),
    );
  service.message("New event", "queue", "event");
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    while (!text.includes('"active":1') || !text.includes("id: 2\n")) {
      const value = await reader.read();
      if (value.done) break;
      text += new TextDecoder().decode(value.value);
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader.cancel().catch(() => {});
  }
  expect(text).toContain("id: 1");
  expect(text).toContain("id: 2");
  expect(text).toContain("event: change");
  expect(text).toContain(
    JSON.stringify({ research_id: service.researchId, seq: 2 }),
  );
  expect(text).not.toContain("New event");
  expect(text).not.toContain('"effects"');
  expect(text).toContain("event: runtime");
  expect(text).toContain('"active":1');
});

it("coalesces a backlog into its latest sequence and resumes from Last-Event-ID", async () => {
  const { store, service, server, headers } = await fixture();
  for (let i = 0; i < 540; i++)
    service.message("Replay event " + i, "queue", "replay-" + i);
  const latest = service.research().state_version;
  const readChanges = async (
    after: number,
    target: number,
    update?: () => void,
  ) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const seen: { research_id: string; seq: number }[] = [];
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(server.address + "/api/events?after=0", {
        headers: { ...headers, "Last-Event-ID": String(after) },
        signal: controller.signal,
      });
      reader = response.body!.getReader();
      update?.();
      let buffered = "";
      while (!seen.some((value) => value.seq >= target)) {
        const result = await reader.read();
        if (result.done) break;
        buffered += new TextDecoder().decode(result.value);
        let end: number;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (!frame.includes("event: change\n")) continue;
          const value = JSON.parse(/^data: (.+)$/m.exec(frame)![1]!);
          expect(frame).toContain("id: " + value.seq + "\n");
          seen.push(value);
        }
      }
      return seen;
    } finally {
      clearTimeout(timer);
      controller.abort();
      await reader?.cancel().catch(() => {});
    }
  };
  expect(await readChanges(2, latest)).toEqual([
    { research_id: service.researchId, seq: latest },
  ]);
  expect(
    await readChanges(latest, latest + 1, () => {
      service.message("After reconnect", "queue", "after-reconnect");
    }),
  ).toEqual([{ research_id: service.researchId, seq: latest + 1 }]);

  // Notifications do not replace the persisted events or historical snapshots.
  const historical = await (
    await fetch(server.address + "/api/snapshot?as_of=" + latest, { headers })
  ).json();
  const current = await (
    await fetch(server.address + "/api/snapshot", { headers })
  ).json();
  expect(historical.messages).toHaveLength(540);
  expect(current.messages).toHaveLength(541);
  expect(store.events(service.researchId, latest)).toHaveLength(1);
});

it("rejects malformed and future notification cursors", async () => {
  const { server, headers } = await fixture();
  for (const after of ["-1", "2", "0.5", "invalid"]) {
    expect(
      (
        await fetch(server.address + "/api/events?after=" + after, {
          headers,
        })
      ).status,
    ).toBe(400);
  }
});

it("keeps the SSE stream connected after writing a large runtime event", async () => {
  const { store, service, server, headers } = await fixture();
  const queue = Array.from({ length: 6000 }, (_, i) =>
    String(i).padStart(12, "0"),
  );
  const runtimeStatus = store.runtimeStatus.bind(store);
  const mock = vi.spyOn(store, "runtimeStatus").mockImplementation((id) => ({
    ...runtimeStatus(id),
    evaluation_queue: queue,
  }));
  const controller = new AbortController();
  const response = await fetch(server.address + "/api/events", {
    headers,
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (value: string) => {
    while (!text.includes(value)) {
      const part = await reader.read();
      if (part.done) throw new Error("SSE stream closed early");
      text += decoder.decode(part.value, { stream: true });
    }
  };
  try {
    await readUntil(JSON.stringify(queue));
    service.message(
      "Update after the large event",
      "queue",
      "after-large-event",
    );
    await readUntil("id: " + service.research().state_version + "\n");
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
    mock.mockRestore();
  }
});

it("streams queue cancellation without creating a research history event", async () => {
  const { store, service, server, headers } = await fixture();
  const { workerFixture } = await import("../support/research.js");
  const worker = workerFixture(service.research());
  store.mutate(service.researchId, "worker_created", (m) =>
    store.saveWorker(m, worker),
  );
  store.enqueue(
    service.researchId,
    "supervisor",
    "begin_evaluation",
    { worker_id: worker.worker_id },
    "queued-run",
  );
  const seq = service.research().state_version;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(server.address + "/api/events?after=" + seq, {
      headers,
      signal: controller.signal,
    });
    reader = response.body!.getReader();
    const until = async (expected: string) => {
      let text = "";
      while (!text.includes(expected)) {
        const part = await reader!.read();
        if (part.done)
          throw new Error("Event stream ended before the runtime update");
        text += new TextDecoder().decode(part.value);
      }
      expect(text).not.toContain("event: change");
      expect(text).toContain("event: runtime");
    };
    await until('"evaluation_queue":' + JSON.stringify([worker.worker_id]));
    store.mutate(
      service.researchId,
      "evaluation_cancel_requested",
      () => {
        store.finish("queued-run", null, "Cancelled before launch");
        return { cancelled: true };
      },
      "cancel-request",
    );
    await until('"evaluation_queue":[]');
    expect(service.research().state_version).toBe(seq);
    expect(store.events(service.researchId, seq)).toEqual([]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
});

it("clears SSE occupancy when stop occurs during a usage read, even when an external lease remains", async () => {
  const { store, service, server, headers } = await fixture();
  store.db
    .prepare("INSERT INTO llm_requests VALUES(?,?,?,?,?,?,?)")
    .run(
      "helper",
      service.researchId,
      process.pid,
      "identity",
      "helper",
      "active",
      1,
    );
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let release: ((value: ReturnType<typeof emptyUsage>) => void) | undefined;
  let restoreUsageRead: (() => void) | undefined;
  try {
    const response = await fetch(server.address + "/api/events", {
      headers,
      signal: controller.signal,
    });
    reader = response.body!.getReader();
    const until = async (expected: string) => {
      let text = "";
      while (!text.includes(expected)) {
        const part = await reader!.read();
        if (part.done)
          throw new Error("Event stream ended before the runtime update");
        text += new TextDecoder().decode(part.value);
      }
      return text;
    };
    await until('"active":1');
    let reading!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const pending = new Promise<ReturnType<typeof emptyUsage>>((resolve) => {
      release = resolve;
    });
    const usageRead = vi
      .spyOn(ResearchUsageReader.prototype, "read")
      .mockImplementationOnce(() => {
        reading();
        return pending;
      });
    restoreUsageRead = () => usageRead.mockRestore();
    await started;
    store.mutate(service.researchId, "stop", (m) => {
      m.research.status = "stopped";
    });
    // A different usage subtotal forces an update; unchanged values could mask
    // stale occupancy through the stream's normal deduplication.
    release!({ ...emptyUsage(), output: 1, total_tokens: 1 });
    const text = await until('"active":null');
    expect(text).not.toContain('"active":1');
    expect(text).toContain('"total_tokens":0');
    expect(text).not.toContain('"total_tokens":1');
    expect(text).toContain('"queued":null');
    expect(text).toContain('"evaluation_queue":[]');
    expect(store.requestCounts(service.researchId)).toEqual([
      { status: "active", n: 1 },
    ]);
  } finally {
    release?.(emptyUsage());
    restoreUsageRead?.();
    clearTimeout(timeout);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
});

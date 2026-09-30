import { expect, it } from "vitest";
import { httpFixture as fixture } from "../support/http-server.js";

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
      "INSERT INTO requests(id,research_id,owner_pid,owner_start,source,state,created_at) VALUES(?,?,?,?,?,?,?)",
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

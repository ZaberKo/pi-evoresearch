import { afterEach, expect, it, vi } from "vitest";
import { command } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

it("submits distinct command IDs without secure-context randomUUID", async () => {
  const getRandomValues = globalThis.crypto.getRandomValues.bind(
    globalThis.crypto,
  );
  vi.stubGlobal("crypto", { getRandomValues });
  vi.stubGlobal("sessionStorage", { getItem: () => "fixture-token" });
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => ({
    ok: true,
    json: async () => ({ commit_seq: 1 }),
  }));
  vi.stubGlobal("fetch", fetch);
  await command("pause");
  await command("message", { text: "Hello" });
  const bodies = fetch.mock.calls.map((args) =>
    JSON.parse(args[1].body as string),
  );
  expect(bodies[0]).toMatchObject({
    command: "pause",
    request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
  expect(bodies[1]).toMatchObject({ command: "message", text: "Hello" });
  expect(bodies[0].request_id).not.toBe(bodies[1].request_id);
});

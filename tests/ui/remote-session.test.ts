import { recentSessionPage } from "../../src/pi/session-pages.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../../src/client.js";
import {
  RemoteConversationFeed,
  type LiveConversationPage,
} from "../../src/ui/remote-session.js";
import { type NativeEntry } from "../../src/ui/conversation.js";

const feeds: RemoteConversationFeed[] = [];
afterEach(() => {
  for (const feed of feeds.splice(0)) feed.dispose();
  vi.useRealTimers();
});
const snapshot = (): LiveConversationPage => ({
  live: true,
  epoch: "first-role-process",
  sequence: 2,
  reset: {
    entries: [],
    cwd: "/tmp",
    path: "/tmp/session.jsonl",
    system_prompt: "System",
    display: {
      response_speed: null,
      model: null,
      model_name: null,
      thinking_level: null,
      context_usage: null,
    },
    commands: [],
    pending_tool_calls: [],
    compacting: false,
  },
  events: [],
});
function create(
  request: ConstructorParameters<typeof RemoteConversationFeed>[5],
) {
  const receive = vi.fn();
  const failure = vi.fn();
  const feed = new RemoteConversationFeed(
    {} as Connection,
    "researcher",
    receive,
    failure,
    false,
    request,
  );
  feeds.push(feed);
  return { feed, receive, failure };
}

describe("remote conversation continuity", () => {
  it("continues from the snapshot cursor and rejects gaps before replacing from a fresh snapshot", async () => {
    vi.useFakeTimers();
    const first = snapshot();
    const next: LiveConversationPage = {
      live: true,
      epoch: first.epoch,
      sequence: 3,
      events: [{ sequence: 3, event: { type: "agent_start" } }],
    };
    const gap: LiveConversationPage = {
      live: true,
      epoch: first.epoch,
      sequence: 5,
      events: [{ sequence: 5, event: { type: "agent_start" } }],
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce(gap)
      .mockResolvedValue(first);
    const { receive } = create(request);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls[1]?.[2]).toEqual({
      epoch: first.epoch,
      sequence: 2,
    });
    expect(receive.mock.calls.map(([page]) => page)).toEqual([first, next]);
    await vi.advanceTimersByTimeAsync(250);
    expect(receive).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls[3]?.[2]).toBeUndefined();
    expect(receive).toHaveBeenLastCalledWith(first);
  });

  it("reconnects with a snapshot after a failed request", async () => {
    vi.useFakeTimers();
    const request = vi
      .fn()
      .mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new Error("Disconnected"))
      .mockResolvedValue(snapshot());
    const { failure } = create(request);
    await vi.advanceTimersByTimeAsync(500);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[2]?.[2]).toBeUndefined();
  });

  it("ignores an in-flight reply after changing the viewed session or requesting a reset", async () => {
    vi.useFakeTimers();
    let resolve!: (page: LiveConversationPage) => void;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<LiveConversationPage>((done) => {
            resolve = done;
          }),
      )
      .mockResolvedValue(snapshot());
    const { feed, receive } = create(request);
    feed.resync();
    resolve(snapshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(request.mock.calls[1]?.[2]).toBeUndefined();
    expect(receive).toHaveBeenCalledTimes(1);
    feed.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retains the owning tool call when the latest page begins with its result", () => {
    const entries: NativeEntry[] = [
      { message: { role: "user", content: "Old" } },
      {
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "one", name: "custom", arguments: {} },
          ],
        },
      },
      { message: { role: "toolResult", toolCallId: "one", content: [] } },
      { message: { role: "assistant", content: [] } },
    ];
    expect(recentSessionPage(entries, 2)).toEqual({
      entries: entries.slice(1),
      earlier: 1,
    });
  });
});

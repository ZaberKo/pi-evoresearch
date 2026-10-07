import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../src/client.js";
import type { Worker } from "../../src/protocol/index.js";
import { ConversationPane } from "../../src/ui/conversation-pane.js";
import type { LiveConversationPage } from "../../src/ui/remote-session.js";
import { panelFixture } from "../support/panel.js";

vi.mock("../../src/client.js", async (original) => ({
  ...(await original<typeof client>()),
  snapshot: vi.fn(),
  command: vi.fn(),
  sessionLog: vi.fn(),
  get: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

type Page = Awaited<ReturnType<typeof client.sessionLog>>;

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function page(
  text: string,
  nextBefore: number | null = 100,
): Page & {
  entries: ReturnType<SessionManager["getEntries"]>;
  system_prompt: string;
} {
  const manager = SessionManager.inMemory();
  manager.appendMessage(fauxAssistantMessage(text));
  return {
    entries: manager.getEntries(),
    model: null,
    display: null,
    total: nextBefore === null ? 1 : nextBefore + 1,
    next_before: nextBefore,
    path: "/tmp/session.jsonl",
    system_prompt: "System",
  };
}

function fixture(readOnly = true) {
  const original = panelFixture({ activateInput: false, readOnly });
  original.panel.dispose();
  const repaint = vi.fn();
  const onError = vi.fn();
  const pane = new ConversationPane({
    tui: original.tui,
    theme: original.theme,
    connection: original.connection,
    readOnly: () => readOnly,
    refresh: vi.fn(),
    refreshing: () => false,
    repaint,
    onError,
    onCommands: vi.fn(),
  });
  pane.open("researcher");
  return {
    ...original,
    pane,
    repaint,
    onError,
    text: () => pane.render(140, 60).join("\n"),
  };
}

describe("conversation request ownership", () => {
  it("does not prepend an older persisted page after a live reset replaces the session", async () => {
    const { pane, data, text, repaint, onError } = fixture(false);
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Previous recent"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      pane.handleKey("p");
      expect(pane.busy).toBe(true);
      const replacement = page("Replacement live");
      vi.mocked(client.get).mockResolvedValue({
        live: true,
        epoch: "replacement",
        sequence: 1,
        events: [],
        reset: {
          entries: replacement.entries,
          cwd: "/tmp",
          path: replacement.path,
          system_prompt: replacement.system_prompt,
          display: {
            model: null,
            model_name: null,
            thinking_level: null,
            context_usage: null,
            response_speed: null,
          },
          compacting: false,
          commands: [],
          pending_tool_calls: [],
        },
      } satisfies LiveConversationPage);
      await vi.advanceTimersByTimeAsync(250);
      expect(text()).toContain("Replacement live");
      const paints = repaint.mock.calls.length;
      older.resolve(page("Previous older", null));
      await vi.advanceTimersByTimeAsync(0);
      expect(text()).not.toContain("Previous older");
      expect(pane.busy).toBe(false);
      expect(repaint).toHaveBeenCalledTimes(paints);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      pane.dispose();
    }
  });

  it.each(["success", "error"] as const)(
    "ignores an initial request's stale %s after switching A → B → A",
    async (outcome) => {
      const { pane, data, text } = fixture();
      data.workers = ["A", "B"].map(
        (worker_id) => ({ worker_id, status: "completed" }) as Worker,
      );
      const earlier = pending<Page>();
      vi.mocked(client.sessionLog)
        .mockReturnValueOnce(earlier.promise)
        .mockResolvedValueOnce(page("Worker B"))
        .mockResolvedValueOnce(page("Worker A current"));
      try {
        pane.open("worker", "A");
        const loading = pane.sync(data);
        pane.open("worker", "B");
        await pane.sync(data);
        pane.open("worker", "A");
        await pane.sync(data);
        if (outcome === "success") earlier.resolve(page("Worker A stale"));
        else earlier.reject(new Error("Stale initial failure"));
        await expect(loading).resolves.toBeUndefined();
        expect(text()).toContain("Worker A current");
        expect(text()).not.toContain("Worker A stale");
      } finally {
        pane.dispose();
      }
    },
  );

  it.each(["success", "error"] as const)(
    "keeps the new pagination busy when an old A → B → A request finishes with %s",
    async (outcome) => {
      const { pane, data, text, onError, repaint } = fixture();
      data.workers = ["A", "B"].map(
        (worker_id) => ({ worker_id, status: "completed" }) as Worker,
      );
      const oldPage = pending<Page>();
      const newPage = pending<Page>();
      vi.mocked(client.sessionLog)
        .mockResolvedValueOnce(page("Worker A original"))
        .mockReturnValueOnce(oldPage.promise)
        .mockResolvedValueOnce(page("Worker B"))
        .mockResolvedValueOnce(page("Worker A current"))
        .mockReturnValueOnce(newPage.promise);
      try {
        pane.open("worker", "A");
        await pane.sync(data);
        pane.handleKey("p");
        pane.open("worker", "B");
        await pane.sync(data);
        pane.open("worker", "A");
        await pane.sync(data);
        pane.handleKey("p");
        expect(pane.busy).toBe(true);
        const paints = repaint.mock.calls.length;
        if (outcome === "success") oldPage.resolve(page("Stale older", null));
        else oldPage.reject(new Error("Stale pagination failure"));
        await vi.advanceTimersByTimeAsync(0);
        expect(pane.busy).toBe(true);
        expect(onError).not.toHaveBeenCalled();
        expect(repaint).toHaveBeenCalledTimes(paints);
        newPage.resolve(page("Current older", null));
        await vi.advanceTimersByTimeAsync(0);
        expect(pane.busy).toBe(false);
        expect(text()).toContain("Current older");
        expect(text()).toContain("Worker A current");
        expect(text()).not.toContain("Stale older");
      } finally {
        pane.dispose();
      }
    },
  );

  it("invalidates pending pagination across context → history switches", async () => {
    const { pane, data, text } = fixture();
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Original history"))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page("Retained context"))
      .mockResolvedValueOnce(page("Current history"));
    try {
      await pane.sync(data);
      pane.handleKey("p");
      pane.handleKey("c");
      await pane.sync(data);
      pane.handleKey("c");
      await pane.sync(data);
      older.resolve(page("Obsolete history page", null));
      await vi.advanceTimersByTimeAsync(0);
      expect(text()).toContain("Current history");
      expect(text()).not.toContain("Obsolete history page");
    } finally {
      pane.dispose();
    }
  });

  it("only applies the latest persisted snapshot request", async () => {
    const { pane, data, text } = fixture();
    const earlier = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce(page("New snapshot"));
    try {
      const loading = pane.sync(data);
      await pane.sync({ ...data, as_of_seq: data.as_of_seq + 1 });
      earlier.resolve(page("Old snapshot"));
      await loading;
      expect(text()).toContain("New snapshot");
      expect(text()).not.toContain("Old snapshot");
    } finally {
      pane.dispose();
    }
  });

  it("invalidates an older page when following the latest snapshot again", async () => {
    const { pane, data, text } = fixture();
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Original snapshot"))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page("Replacement snapshot"));
    try {
      await pane.sync(data);
      pane.handleKey("p");
      pane.handleKey("\x1b[1;5F");
      await pane.sync({ ...data, as_of_seq: data.as_of_seq + 1 });
      older.resolve(page("Old earlier snapshot", null));
      await vi.advanceTimersByTimeAsync(0);
      expect(text()).toContain("Replacement snapshot");
      expect(text()).not.toContain("Old earlier snapshot");
    } finally {
      pane.dispose();
    }
  });

  it.each(["disconnect", "dispose"] as const)(
    "does not publish an initial page failure after %s",
    async (action) => {
      const { pane, data, text, onError, repaint } = fixture();
      const initial = pending<Page>();
      vi.mocked(client.sessionLog)
        .mockResolvedValueOnce(page("Visible evidence"))
        .mockReturnValueOnce(initial.promise);
      try {
        await pane.sync(data);
        const loading = pane.sync({ ...data, as_of_seq: data.as_of_seq + 1 });
        pane[action]();
        const visible = text();
        const paints = repaint.mock.calls.length;
        initial.reject(new Error("Disconnected request"));
        await expect(loading).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(0);
        expect(text()).toBe(visible);
        expect(onError).not.toHaveBeenCalled();
        expect(repaint).toHaveBeenCalledTimes(paints);
        expect(pane.busy).toBe(false);
      } finally {
        pane.dispose();
      }
    },
  );

  it.each([
    ["disconnect", "success"],
    ["disconnect", "error"],
    ["dispose", "success"],
    ["dispose", "error"],
  ] as const)("%s ignores a stale pagination %s", async (action, outcome) => {
    const { pane, data, text, onError, repaint } = fixture();
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Visible evidence"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      pane.handleKey("p");
      expect(pane.busy).toBe(true);
      pane[action]();
      const visible = text();
      const paints = repaint.mock.calls.length;
      if (outcome === "success") older.resolve(page("Obsolete page", null));
      else older.reject(new Error("Obsolete pagination failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(text()).toBe(visible);
      expect(onError).not.toHaveBeenCalled();
      expect(repaint).toHaveBeenCalledTimes(paints);
      expect(pane.busy).toBe(false);
    } finally {
      pane.dispose();
    }
  });

  it("preserves valid pagination and scroll position across read-only snapshot refreshes", async () => {
    const { pane, data, text } = fixture();
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Recent evidence"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      pane.handleKey("p");
      await pane.sync(data);
      await pane.sync({ ...data, as_of_seq: data.as_of_seq + 1 });
      expect(pane.busy).toBe(true);
      older.resolve(page("Older evidence", null));
      await vi.advanceTimersByTimeAsync(0);
      const output = text();
      expect(output.indexOf("Older evidence")).toBeLessThan(
        output.indexOf("Recent evidence"),
      );
      expect(pane.transcript.scroll.isFollowingEnd).toBe(false);
      expect(pane.busy).toBe(false);
      expect(client.sessionLog).toHaveBeenCalledTimes(2);
    } finally {
      pane.dispose();
    }
  });

  it("still reports a current pagination error and releases its busy state", async () => {
    const { pane, data, onError } = fixture();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Recent evidence"))
      .mockRejectedValueOnce(new Error("Current pagination failure"));
    try {
      await pane.sync(data);
      pane.handleKey("p");
      await vi.advanceTimersByTimeAsync(0);
      expect(onError).toHaveBeenCalledWith("Error: Current pagination failure");
      expect(pane.busy).toBe(false);
    } finally {
      pane.dispose();
    }
  });

  it("still rejects an initial page failure belonging to the current view", async () => {
    const { pane, data } = fixture();
    vi.mocked(client.sessionLog).mockRejectedValueOnce(
      new Error("Current initial failure"),
    );
    try {
      await expect(pane.sync(data)).rejects.toThrow("Current initial failure");
    } finally {
      pane.dispose();
    }
  });
});

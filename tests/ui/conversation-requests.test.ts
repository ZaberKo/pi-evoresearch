import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../src/client.js";
import type { Worker } from "../../src/protocol/index.js";
import { ConversationPane } from "../../src/ui/conversation-pane.js";
import { ConversationView } from "../../src/ui/conversation.js";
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

function advanceSession(data: ReturnType<typeof fixture>["data"]) {
  const seq = data.as_of_seq + 1;
  return {
    ...data,
    as_of_seq: seq,
    research: {
      ...data.research,
      researcher_session: {
        file_path: "/tmp/session.jsonl",
        session_id: "researcher-session",
        last_entry_id: String(seq),
        leaf_id: String(seq),
        branch_hash: String(seq),
      },
    },
  };
}

function loadEarlier(pane: ConversationPane) {
  pane.render(140, 60);
  pane.handleKey("\x1b[1;5H");
  pane.handleKey("\x1b[5~");
}

it("shows all live Context and prepends Full History from the received branch without losing live output", async () => {
  const { pane } = fixture(false);
  const manager = SessionManager.inMemory();
  for (let index = 0; index < 240; index++)
    manager.appendMessage({
      role: "user",
      content: "Saved message " + index,
      timestamp: index,
    });
  const updates = vi.mocked(client.get);
  updates.mockResolvedValue({
    live: true,
    epoch: "long-session",
    sequence: 0,
    events: [],
    reset: {
      entries: manager.getBranch(),
      cwd: "/tmp",
      path: "/tmp/live.jsonl",
      system_prompt: "",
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
  const render = () => pane.render(140, 12);
  const home = () => pane.handleKey("\x1b[1;5H");
  try {
    await vi.advanceTimersByTimeAsync(250);
    render();
    home();
    expect(render().join("\n")).toContain("Saved message 0");
    pane.handleKey("c");
    await vi.advanceTimersByTimeAsync(0);
    render();
    home();
    const before = render();
    const first = before.findIndex((line) =>
      line.includes("Saved message 140"),
    );
    expect(first).toBeGreaterThanOrEqual(0);

    updates.mockResolvedValue({
      live: true,
      epoch: "long-session",
      sequence: 1,
      events: [
        {
          sequence: 1,
          event: {
            type: "message_end",
            message: fauxAssistantMessage("Newest live reply"),
          },
        },
      ],
    } satisfies LiveConversationPage);
    await vi.advanceTimersByTimeAsync(250);
    const reads = updates.mock.calls.length;
    pane.scrollBy(-1);
    expect(render()[first]).toContain("Saved message 140");
    home();
    expect(render().join("\n")).toContain("Saved message 40");
    pane.handleKey("\x1b[1;5F");
    expect(render().join("\n")).toContain("Newest live reply");
    expect(client.sessionLog).not.toHaveBeenCalled();
    expect(updates).toHaveBeenCalledTimes(reads);
  } finally {
    pane.dispose();
  }
});

it("reuses finalized Context components across live resets and replaces them after a context edit", async () => {
  const { pane } = fixture(false);
  const manager = SessionManager.inMemory();
  const entry = manager.appendMessage({
    role: "user",
    content: "Original context",
    timestamp: 0,
  });
  const publish = () =>
    vi.mocked(client.get).mockResolvedValue({
      live: true,
      epoch: "canonical",
      sequence: 0,
      events: [],
      reset: {
        entries: manager.getBranch(),
        cwd: "/tmp",
        path: "/tmp/live.jsonl",
        system_prompt: "",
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
  const reset = vi.spyOn(ConversationView.prototype, "reset");
  try {
    publish();
    await vi.advanceTimersByTimeAsync(250);
    expect(reset).toHaveBeenCalledTimes(1);
    manager.appendMessage(fauxAssistantMessage("Canonical reply"));
    publish();
    await vi.advanceTimersByTimeAsync(250);
    expect(pane.render(140, 40).join("\n")).toContain("Canonical reply");
    expect(reset).toHaveBeenCalledTimes(1);

    manager.appendContextEdit(entry, { content: "Updated context" });
    publish();
    await vi.advanceTimersByTimeAsync(250);
    const output = pane.render(140, 40).join("\n");
    expect(output).toContain("Updated context");
    expect(output).not.toContain("Original context");
    expect(reset).toHaveBeenCalledTimes(2);
  } finally {
    reset.mockRestore();
    pane.dispose();
  }
});

it.each(["Context", "Full History"] as const)(
  "updates %s before showing replies that arrive in the same poll as compaction",
  async (view) => {
    const { pane, text } = fixture(false);
    if (view === "Full History") pane.handleKey("c");
    pane.toggleTools();
    const manager = SessionManager.inMemory();
    manager.appendMessage(fauxAssistantMessage("Conversation before the cut"));
    const kept = manager.appendMessage(
      fauxAssistantMessage("Conversation retained by Pi"),
    );
    const updates = vi.mocked(client.get);
    const publish = (sequence: number) =>
      updates.mockResolvedValue({
        live: true,
        epoch: "compact-session",
        sequence,
        events: [],
        reset: {
          entries:
            view === "Context" ? manager.getBranch() : manager.getEntries(),
          leaf_id: manager.getLeafId(),
          cwd: "/tmp",
          path: "/tmp/live.jsonl",
          system_prompt: "",
          display: {
            model: null,
            model_name: null,
            thinking_level: null,
            context_usage: null,
            response_speed: null,
          },
          commands: [],
          compacting: false,
          pending_tool_calls: [],
        },
      } satisfies LiveConversationPage);
    try {
      publish(0);
      await vi.advanceTimersByTimeAsync(250);
      expect(text()).toContain("Conversation before the cut");

      const result = {
        summary: "New saved summary",
        firstKeptEntryId: kept,
        tokensBefore: 300,
        estimatedTokensAfter: 30,
      };
      manager.appendCompaction(result.summary, kept, result.tokensBefore);
      const reply = fauxAssistantMessage("Reply after compaction");
      manager.appendMessage(reply);
      publish(2);
      updates.mockResolvedValueOnce({
        live: true,
        epoch: "compact-session",
        sequence: 2,
        events: [
          {
            sequence: 1,
            event: {
              type: "compaction_end",
              reason: "threshold",
              result,
              aborted: false,
              willRetry: false,
            },
          },
          { sequence: 2, event: { type: "message_end", message: reply } },
        ],
      } satisfies LiveConversationPage);
      await vi.advanceTimersByTimeAsync(250);
      expect(text()).toContain("Conversation before the cut");
      expect(text()).not.toContain("Reply after compaction");

      await vi.advanceTimersByTimeAsync(250);
      const updated = text();
      expect(updated).toContain("New saved summary");
      expect(updated).toContain("Conversation retained by Pi");
      expect(updated).toContain("Reply after compaction");
      expect(updated.includes("Conversation before the cut")).toBe(
        view === "Full History",
      );
    } finally {
      pane.dispose();
    }
  },
);

it("does not reload saved Context when unrelated research events arrive", async () => {
  const { pane, data, text } = fixture();
  const selected = advanceSession(data);
  const read = vi
    .mocked(client.sessionLog)
    .mockResolvedValue(page("Saved Context", null));
  try {
    await pane.sync(selected);
    for (let index = 1; index <= 10; index++)
      await pane.sync({ ...selected, as_of_seq: selected.as_of_seq + index });
    expect(text()).toContain("Saved Context");
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    pane.dispose();
  }
});

describe("conversation request ownership", () => {
  it("does not prepend an older persisted page after a live reset replaces the session", async () => {
    const { pane, data, text, repaint, onError } = fixture(false);
    pane.handleKey("c");
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Previous recent"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      loadEarlier(pane);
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
      pane.handleKey("c");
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
        loadEarlier(pane);
        pane.open("worker", "B");
        await pane.sync(data);
        pane.open("worker", "A");
        await pane.sync(data);
        loadEarlier(pane);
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

  it("invalidates pending pagination across history → context → history switches", async () => {
    const { pane, data, text } = fixture();
    pane.handleKey("c");
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Original history"))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page("Retained context"))
      .mockResolvedValueOnce(page("Current history"));
    try {
      await pane.sync(data);
      loadEarlier(pane);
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
      await pane.sync(advanceSession(data));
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
    pane.handleKey("c");
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Original snapshot"))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(page("Replacement snapshot"));
    try {
      await pane.sync(data);
      loadEarlier(pane);
      pane.handleKey("\x1b[1;5F");
      await pane.sync(advanceSession(data));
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
        const loading = pane.sync(advanceSession(data));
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
    pane.handleKey("c");
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Visible evidence"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      loadEarlier(pane);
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
    pane.handleKey("c");
    const older = pending<Page>();
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Recent evidence"))
      .mockReturnValueOnce(older.promise);
    try {
      await pane.sync(data);
      loadEarlier(pane);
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
    pane.handleKey("c");
    vi.mocked(client.sessionLog)
      .mockResolvedValueOnce(page("Recent evidence"))
      .mockRejectedValueOnce(new Error("Current pagination failure"));
    try {
      await pane.sync(data);
      loadEarlier(pane);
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

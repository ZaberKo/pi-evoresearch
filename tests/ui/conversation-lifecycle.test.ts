import { workerSession } from "../support/worker-session.js";
import { useContextDirectories } from "../support/pi-context.js";
import { modelContextEntries } from "../../src/pi/context-entries.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../../src/client.js";
import type {
  Review,
  SessionLogPage,
  Worker,
} from "../../src/protocol/index.js";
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
const directory = useContextDirectories();

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

function livePage(): LiveConversationPage {
  const manager = SessionManager.inMemory();
  manager.appendMessage(
    fauxAssistantMessage([
      { type: "text", text: "Retained research evidence" },
    ]),
  );
  return {
    live: true,
    epoch: "researcher-process",
    sequence: 1,
    events: [],
    reset: {
      entries: manager.getBranch(),
      cwd: "/tmp",
      path: "/tmp/live-researcher.jsonl",
      system_prompt: "Researcher system prompt",
      display: {
        model: "test/research-model",
        model_name: "Research Model",
        thinking_level: "high",
        context_usage: { tokens: 12000, contextWindow: 100000, percent: 12 },
        response_speed: {
          tokens_per_second: 42.3,
          estimated: false,
          streaming: true,
        },
      },
      compacting: true,
      commands: [],
      pending_tool_calls: [],
    },
  };
}

async function livePanel() {
  const fixture = panelFixture({ activateInput: false });
  const page = livePage();
  vi.mocked(client.get).mockResolvedValue(page);
  vi.mocked(client.sessionLog).mockResolvedValue({
    model: page.reset!.display.model,
    display: page.reset!.display,
    entries: page.reset!.entries,
    total: page.reset!.entries.length,
    next_before: null,
    path: page.reset!.path,
    system_prompt: page.reset!.system_prompt,
  });
  await vi.advanceTimersByTimeAsync(250);
  const rendered = () => fixture.panel.render(160).join("\n");
  expect(rendered()).toContain("TPS: 42.3 tok/s");
  expect(rendered()).toContain("compacting");
  return { ...fixture, page, rendered };
}

function expectRetainedSession(text: string) {
  expect(text).toContain("Retained research evidence");
  expect(text).toContain("Research Model");
  expect(text).toContain("12.0k/100.0k");
  expect(text).toContain("think:high");
}

describe("conversation disconnects", () => {
  it("clears live indicators after losing the Supervisor, keeps evidence, and reconnects with a fresh snapshot", async () => {
    const { panel, data, rendered } = await livePanel();
    expectRetainedSession(rendered());
    vi.mocked(client.snapshot).mockRejectedValue(new Error("Supervisor lost"));
    await panel.refresh();

    const disconnected = rendered();
    expectRetainedSession(disconnected);
    expect(disconnected).toContain("TPS: —");
    expect(disconnected).not.toContain("compacting");
    expect(disconnected).toContain("Disconnected · message input unavailable");
    const polls = vi.mocked(client.get).mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(client.get).toHaveBeenCalledTimes(polls);

    vi.mocked(client.snapshot).mockResolvedValue(data);
    await panel.refresh();
    expectRetainedSession(rendered());
    expect(rendered()).toContain("TPS: 42.3 tok/s");
    expect(rendered()).toContain("compacting");
    expect(client.get).toHaveBeenLastCalledWith(
      expect.anything(),
      "/api/session-live?target=researcher",
    );
  });

  it("clears transient indicators after a failed live-feed request and retries on the next successful research snapshot", async () => {
    const { panel, page, rendered } = await livePanel();
    vi.mocked(client.get).mockRejectedValue(new Error("Live feed lost"));
    await vi.advanceTimersByTimeAsync(250);

    expectRetainedSession(rendered());
    expect(rendered()).toContain("TPS: —");
    expect(rendered()).not.toContain("compacting");
    const polls = vi.mocked(client.get).mock.calls.length;
    await vi.advanceTimersByTimeAsync(250);
    expect(client.get).toHaveBeenCalledTimes(polls);

    vi.mocked(client.get).mockResolvedValue(page);
    await panel.refresh();
    expectRetainedSession(rendered());
    expect(rendered()).toContain("TPS: 42.3 tok/s");
    expect(rendered()).toContain("compacting");
    expect(client.get).toHaveBeenLastCalledWith(
      expect.anything(),
      "/api/session-live?target=researcher",
    );
  });
});

describe("persisted conversation ownership", () => {
  function paneFixture() {
    const fixture = panelFixture({ activateInput: false });
    fixture.panel.dispose();
    vi.mocked(client.get).mockClear();
    const pane = new ConversationPane({
      tui: fixture.tui,
      theme: fixture.theme,
      connection: fixture.connection,
      readOnly: () => false,
      refresh: vi.fn(),
      refreshing: () => false,
      repaint: vi.fn(),
      onError: vi.fn(),
      onCommands: vi.fn(),
    });
    return { ...fixture, pane };
  }

  it("reads terminal Worker sessions from storage without polling a process that cannot resume", async () => {
    const { pane, data } = paneFixture();
    data.workers = [{ worker_id: "worker", status: "completed" } as Worker];
    try {
      await pane.sync(data);
      pane.open("worker", "worker");
      await pane.sync(data);
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.get).not.toHaveBeenCalled();
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "worker",
        data.as_of_seq,
        "context",
      );
    } finally {
      pane.dispose();
    }
  });

  it("renders a compaction-first Worker and switches between its own full history and latest context", async () => {
    const { pane, data } = paneFixture();
    const { child } = await workerSession(directory());
    child.appendCompaction("LATEST_WORKER_SUMMARY", null, 200);
    child.appendMessage({
      role: "user",
      content: "AFTER_WORKER_COMPACT",
      timestamp: Date.now(),
    });
    data.workers = [
      {
        worker_id: "child",
        status: "completed",
        worktree_path: "/tmp",
      } as Worker,
    ];
    vi.mocked(client.sessionLog).mockImplementation(
      async (_connection, target, _seq, view) => {
        expect(target).toBe("child");
        const entries =
          view === "context"
            ? modelContextEntries(child.getEntries())
            : child.getEntries();
        return {
          entries,
          total: entries.length,
          next_before: null,
          path: child.getSessionFile()!,
          system_prompt: "Worker system",
          model: null,
          display: null,
        };
      },
    );
    const text = () => pane.render(160, 70).join("\n");
    try {
      pane.open("worker", "child");
      await pane.sync(data);
      pane.toggleTools();
      expect(text()).toContain("LATEST_WORKER_SUMMARY");
      expect(text()).toContain("AFTER_WORKER_COMPACT");
      expect(text()).not.toContain("INITIAL_WORKER_SUMMARY");
      expect(text()).not.toContain("FIRST_WORKER_TASK");
      expect(text()).not.toContain("PARENT_RAW");
      pane.handleKey("c");
      await pane.sync(data);
      expect(text()).toContain("INITIAL_WORKER_SUMMARY");
      expect(text()).toContain("FIRST_WORKER_TASK");
      expect(text()).toContain("LATEST_WORKER_SUMMARY");
      expect(text()).not.toContain("PARENT_RAW");
      pane.handleKey("c");
      await pane.sync(data);
      expect(text()).toContain("LATEST_WORKER_SUMMARY");
      expect(text()).not.toContain("INITIAL_WORKER_SUMMARY");
    } finally {
      pane.dispose();
    }
  });

  it("keeps an API-error review connected to its original live session", async () => {
    const { pane, data } = paneFixture();
    data.workers = [{ worker_id: "worker", status: "reviewing" } as Worker];
    data.reviews = [
      {
        worker_id: "worker",
        review_id: "review-one",
        reviewer_id: "reviewer-one",
        status: "api_error",
        decision: null,
      } as Review,
    ];
    try {
      await pane.sync(data);
      pane.open("reviewer", "worker");
      await vi.advanceTimersByTimeAsync(250);
      pane.handleKey("\x1b[B");
      await pane.sync(data);
      await vi.advanceTimersByTimeAsync(250);
      expect(client.get).toHaveBeenCalledWith(
        expect.anything(),
        "/api/session-live?target=review%3Areview-one",
      );
    } finally {
      pane.dispose();
    }
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "does not poll either the latest or fixed %s review",
    async (status) => {
      const { pane, data } = paneFixture();
      data.reviews = [
        {
          worker_id: "worker",
          review_id: "review-one",
          reviewer_id: "reviewer-one",
          status,
          decision: null,
        } as Review,
      ];
      try {
        await pane.sync(data);
        pane.open("reviewer", "worker");
        await pane.sync(data);
        await vi.advanceTimersByTimeAsync(250);
        expect(client.get).not.toHaveBeenCalled();
        expect(client.sessionLog).toHaveBeenLastCalledWith(
          expect.anything(),
          "reviewer:worker",
          data.as_of_seq,
          "context",
        );
        pane.handleKey("\x1b[B");
        await pane.sync(data);
        await vi.advanceTimersByTimeAsync(1000);
        expect(client.get).not.toHaveBeenCalled();
        expect(client.sessionLog).toHaveBeenLastCalledWith(
          expect.anything(),
          "review:review-one",
          data.as_of_seq,
          "context",
        );
      } finally {
        pane.dispose();
      }
    },
  );

  it.each([false, true])(
    "follows a new review only when Latest is selected (fixed older round: %s)",
    async (fixed) => {
      const { pane, data } = paneFixture();
      const earlier = {
        worker_id: "worker",
        review_id: "review-one",
        reviewer_id: "reviewer-one",
        status: "completed",
        decision: "approved",
      } as Review;
      const before = { ...data, reviews: [earlier] };
      try {
        await pane.sync(before);
        pane.open("reviewer", "worker");
        if (fixed) pane.handleKey("\x1b[B");
        await pane.sync(before);
        expect(pane.target).toBe(
          fixed ? "review:review-one" : "reviewer:worker",
        );
        expect(client.get).not.toHaveBeenCalled();

        const current = {
          ...earlier,
          review_id: "review-two",
          reviewer_id: "reviewer-two",
          status: "running",
          decision: null,
        } as Review;
        await pane.sync({ ...before, reviews: [earlier, current] });
        await vi.advanceTimersByTimeAsync(500);
        if (fixed) {
          expect(pane.target).toBe("review:review-one");
          expect(pane.label()).toContain("reviewer-one");
          expect(client.get).not.toHaveBeenCalled();
        } else {
          expect(pane.target).toBe("reviewer:worker");
          expect(client.get).toHaveBeenCalledWith(
            expect.anything(),
            "/api/session-live?target=reviewer%3Aworker",
          );
        }

        await pane.sync({
          ...before,
          reviews: [earlier, { ...current, status: "completed" }],
        });
        const polls = vi.mocked(client.get).mock.calls.length;
        await vi.advanceTimersByTimeAsync(1000);
        expect(client.get).toHaveBeenCalledTimes(polls);
      } finally {
        pane.dispose();
      }
    },
  );

  it("clears an earlier Latest conversation when a new review has no session yet, even while scrolled up", async () => {
    const { pane, data } = paneFixture();
    const earlier = {
      worker_id: "worker",
      review_id: "review-one",
      reviewer_id: "reviewer-one",
      status: "completed",
      decision: "approved",
    } as Review;
    const before = { ...data, reviews: [earlier] };
    const empty: SessionLogPage = {
      model: null,
      display: null,
      entries: [],
      total: 0,
      next_before: null,
      path: null,
      system_prompt: null,
    };
    vi.mocked(client.sessionLog).mockResolvedValue({
      ...empty,
      entries: [
        {
          type: "message",
          id: "old-review-message",
          message: fauxAssistantMessage("Only the previous review knows this"),
        },
      ],
      total: 1,
    });
    let release: ((page: SessionLogPage) => void) | undefined;
    let updating: Promise<void> | undefined;
    try {
      await pane.sync(before);
      pane.open("reviewer", "worker");
      await pane.sync(before);
      expect(pane.render(120, 20).join("\n")).toContain(
        "Only the previous review knows this",
      );
      pane.transcript.scroll.scrollTo(0, { disableFollow: true });
      vi.mocked(client.sessionLog).mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      updating = pane.sync({
        ...before,
        as_of_seq: before.as_of_seq + 1,
        reviews: [
          earlier,
          {
            ...earlier,
            review_id: "review-two",
            reviewer_id: "reviewer-two",
            status: "api_error",
            decision: null,
            session: null,
          },
        ],
      });
      expect(pane.render(120, 20).join("\n")).not.toContain(
        "Only the previous review knows this",
      );
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "reviewer:worker",
        before.as_of_seq + 1,
        "context",
      );
      release!(empty);
      await updating;
      expect(pane.render(120, 20).join("\n")).toContain(
        "No conversation recorded at this point.",
      );
    } finally {
      release?.(empty);
      await updating;
      pane.dispose();
    }
  });
});

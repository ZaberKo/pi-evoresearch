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

async function livePanel(page = livePage()) {
  const fixture = panelFixture({ activateInput: false });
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
  expect(text).toContain("Session: /tmp/live-researcher.jsonl");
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
    expect(disconnected).toContain("Disconnected. Message input unavailable");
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

it("shows off-branch entries only in live Full History", async () => {
  const page = livePage();
  const manager = SessionManager.inMemory();
  const selected = manager.appendMessage({
    role: "user",
    content: "Selected researcher branch",
    timestamp: Date.now(),
  });
  manager.appendMessage(
    fauxAssistantMessage([
      { type: "text", text: "Off-branch assistant reply" },
    ]),
  );
  manager.branch(selected);
  page.reset!.entries = manager.getEntries();
  page.reset!.leaf_id = manager.getLeafId();
  const { panel, rendered } = await livePanel(page);
  expect(rendered()).toContain("Selected researcher branch");
  expect(rendered()).not.toContain("Off-branch assistant reply");
  panel.handleInput("c");
  await vi.advanceTimersByTimeAsync(250);
  expect(rendered()).toContain("Selected researcher branch");
  expect(rendered()).toContain("Off-branch assistant reply");
  expect(client.get).toHaveBeenCalledWith(
    expect.anything(),
    "/api/session-live?target=researcher&view=full",
  );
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
        undefined,
        { terminal: true },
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

  it("shows the same queued Worker status as the Agents list until the experiment starts", async () => {
    const { pane, data } = paneFixture();
    data.workers = [{ worker_id: "worker", status: "running" } as Worker];
    try {
      await pane.sync(data);
      pane.open("worker", "worker");
      await pane.sync({ ...data, evaluation_queue: ["worker"] });
      expect(pane.statusLines(96, "browse")[0]).toContain(
        "waiting for experiment",
      );
      await pane.sync({ ...data, evaluation_queue: [] });
      expect(pane.statusLines(96, "browse")[0]).toContain("running");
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
    "reads the saved log and does not poll a %s review",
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
          "review:review-one",
          data.as_of_seq,
          "context",
          undefined,
          { terminal: true },
        );
        pane.handleKey("[");
        pane.handleKey("]");
        await pane.sync(data);
        await vi.advanceTimersByTimeAsync(1000);
        expect(client.get).not.toHaveBeenCalled();
        expect(client.sessionLog).toHaveBeenCalledOnce();
      } finally {
        pane.dispose();
      }
    },
  );

  it("opens the newest numbered review, then keeps the selected round while new reviews appear", async () => {
    const { pane, data } = paneFixture();
    const first = {
      worker_id: "worker",
      review_id: "review-one",
      reviewer_id: "reviewer-one",
      status: "completed",
      decision: "approved",
    } as Review;
    const second = {
      ...first,
      review_id: "review-two",
      reviewer_id: "reviewer-two",
    } as Review;
    const third = {
      ...second,
      review_id: "review-three",
      reviewer_id: "reviewer-three",
      status: "running",
      decision: null,
    } as Review;
    const before = { ...data, reviews: [first, second] };
    const after = { ...data, reviews: [first, second, third] };
    try {
      await pane.sync(before);
      pane.open("reviewer", "worker");
      await pane.sync(before);
      expect(pane.label()).toBe("Worker worker › Review 2");
      expect(pane.target).toBe("review:review-two");

      pane.handleKey("[");
      expect(pane.label()).toBe("Worker worker › Review 1");
      expect(pane.target).toBe("review:review-one");
      pane.handleKey("[");
      expect(pane.target).toBe("review:review-one");

      pane.handleKey("]");
      expect(pane.target).toBe("review:review-two");
      pane.handleKey("]");
      expect(pane.target).toBe("review:review-two");
      await pane.sync(after);
      expect(pane.target).toBe("review:review-two");
      expect(client.get).not.toHaveBeenCalled();

      pane.handleKey("]");
      await pane.sync(after);
      await vi.advanceTimersByTimeAsync(500);
      expect(pane.label()).toBe("Worker worker › Review 3");
      const [identity] = pane.statusLines(80, "read only");
      expect(identity).toContain("Reviewer reviewer-three");
      expect(identity).toContain("running");
      expect(client.get).toHaveBeenCalledWith(
        expect.anything(),
        "/api/session-live?target=review%3Areview-three",
      );

      await pane.sync({
        ...after,
        reviews: [first, second, { ...third, status: "completed" }],
      });
      const polls = vi.mocked(client.get).mock.calls.length;
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.get).toHaveBeenCalledTimes(polls);

      pane.close();
      pane.open("reviewer", "worker");
      expect(pane.label()).toBe("Worker worker › Review 3");
    } finally {
      pane.dispose();
    }
  });

  it("clears a previous conversation when switching to a review whose session is pending", async () => {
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
      path: "/tmp/review-one.jsonl",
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
      expect(pane.sessionPath).toBe("/tmp/review-one.jsonl");
      expect(pane.render(120, 20).join("\n")).toContain(
        "Only the previous review knows this",
      );
      pane.transcript.scroll.scrollTo(0, { disableFollow: true });
      const after: typeof before = {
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
      };
      await pane.sync(after);
      expect(pane.sessionPath).toBe("/tmp/review-one.jsonl");
      vi.mocked(client.sessionLog).mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      pane.handleKey("]");
      updating = pane.sync(after);
      expect(pane.sessionPath).toBeNull();
      expect(pane.render(120, 20).join("\n")).not.toContain(
        "Only the previous review knows this",
      );
      expect(client.sessionLog).toHaveBeenLastCalledWith(
        expect.anything(),
        "review:review-two",
        after.as_of_seq,
        "context",
        undefined,
        { terminal: true },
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

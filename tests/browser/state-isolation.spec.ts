import { scrollForEarlierMessages } from "./session-scroll.js";
import { test, expect, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Evaluation, Review, Worker } from "../../src/protocol/index.js";
import { writeSessionFile } from "../support/session-file.js";
import {
  connectionFixture,
  isLiveSnapshotRequest,
} from "./connection-fixture.js";

function addWorker(
  f: Awaited<ReturnType<typeof connectionFixture>>,
  workerId: string,
) {
  const worker: Worker = {
    worker_id: workerId,
    research_id: f.research.research_id,
    parent_worker_id: null,
    parent_commit: f.research.baseline.commit,
    status: "running",
    description: workerId,
    assignment: {
      file_path: join(f.root, workerId, "assignment.md"),
      content: workerId,
    },
    worktree_path: f.root,
    branch: workerId,
    experiment_path: join(f.root, workerId),
    created_at: Date.now(),
    finished_at: null,
    final_commit: null,

    report: null,
    result: null,
    session: null,
    researcher_session_snapshot: null,
    last_error: null,
  };
  f.store.mutate(f.research.research_id, "worker_changed", (m) =>
    f.store.saveWorker(m, worker),
  );
  return worker;
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function timeline(page: Page) {
  const bar = page.getByRole("group", { name: "Recorded history" });
  return {
    slider: bar.getByRole("slider", { name: "History event sequence" }),
    loaded: (seq: number) =>
      expect(bar).toContainText(`Historical state · sequence ${seq} ·`),
    live: () =>
      bar.getByRole("button", { name: "Return to current state" }).click(),
  };
}

test("returning to Live cancels a delayed history frame before another seek", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  const delayed = gate();
  let captured = false;
  try {
    for (let number = 0; number < 4; number++)
      fixture.service.message(
        "Observation " + number,
        "queue",
        "seek-" + number,
      );
    await page.goto(fixture.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.route("**/api/snapshot?as_of=2", async (route) => {
      const response = await route.fetch();
      captured = true;
      await delayed.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    const history = timeline(page);
    await history.slider.fill("2");
    await expect.poll(() => captured).toBe(true);
    await history.live();
    await history.slider.fill("3");
    await history.loaded(3);
    delayed.release();
    await expect(history.slider).toHaveValue("3");
    await history.loaded(3);
  } finally {
    delayed.release();
    await page.close();
    await fixture.close();
  }
});

test("a superseded history response cannot jump past a backward seek", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  const later = gate(),
    earlier = gate();
  let laterStarted = false,
    earlierStarted = false;
  try {
    for (let number = 0; number < 5; number++)
      fixture.service.message(
        "Observation " + number,
        "queue",
        "backward-" + number,
      );
    await page.goto(fixture.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    const history = timeline(page);
    await history.slider.fill("2");
    await history.loaded(2);
    await page.route("**/api/snapshot?as_of=6", async (route) => {
      const response = await route.fetch();
      laterStarted = true;
      await later.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    await page.route("**/api/snapshot?as_of=4", async (route) => {
      earlierStarted = true;
      await earlier.promise;
      await route.fulfill({ response: await route.fetch() }).catch(() => {});
    });
    await history.slider.fill("6");
    await expect.poll(() => laterStarted).toBe(true);
    await history.slider.fill("4");
    later.release();
    await expect.poll(() => earlierStarted).toBe(true);
    await expect(history.slider).toHaveValue("4");
    await history.loaded(2);
    earlier.release();
    await history.loaded(4);
  } finally {
    later.release();
    earlier.release();
    await page.close();
    await fixture.close();
  }
});

test("Latest review does not show the previous round while the new session is pending", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    const worker = addWorker(f, "reviewedworker");
    const session = writeSessionFile(join(f.root, "reviewer.jsonl"), [
      {
        type: "message",
        id: "previous",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "user",
          content: "Previous review conversation",
          timestamp: 0,
        },
      },
    ]);
    const review: Review = {
      review_id: "round-one",
      reviewer_id: "reused-reviewer",
      worker_id: worker.worker_id,
      research_id: f.research.research_id,

      status: "completed",
      decision: "approved",
      reviewed_commit: "a".repeat(40),
      feedback: "Approved",
      session,
      created_at: 1,
      finished_at: 2,
      last_error: null,
    };
    f.store.mutate(f.research.research_id, "review_changed", (m) =>
      f.store.saveReview(m, review),
    );
    await page.goto(
      f.url.replace("#token=", `&agent=reviewer:${worker.worker_id}#token=`),
    );
    const log = page.locator(".session-log");
    await expect(log).toContainText("Previous review conversation");
    f.store.mutate(f.research.research_id, "review_changed", (m) => {
      f.store.saveWorker(m, { ...worker, status: "reviewing" });
      f.store.saveReview(m, {
        ...review,
        review_id: "round-two",
        status: "running",
        decision: null,
        reviewed_commit: "b".repeat(40),
        feedback: "",
        session: null,
        // Snapshot insertion order identifies the latest round even when the
        // clock gives both reviews the same timestamp.
        created_at: review.created_at,
        finished_at: null,
      });
    });
    await expect(page.getByLabel("Review details")).toContainText(
      "b".repeat(12),
    );
    await expect(log).toContainText("No conversation recorded at this point.");
    await expect(log).not.toContainText("Previous review conversation");
    await page
      .getByLabel("Review round", { exact: true })
      .selectOption("review:round-one");
    await expect(log).toContainText("Previous review conversation");
  } finally {
    await page.close();
    await f.close();
  }
});

test("two submits before React renders still send only one command", async ({
  page,
}) => {
  const f = await connectionFixture();
  const accepted = gate();
  let commands = 0;
  try {
    await page.route("**/api/commands", async (route) => {
      commands++;
      await accepted.promise;
      await route.fulfill({ json: { commit_seq: 1 } });
    });
    await page.goto(f.url);
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    const input = page.getByLabel("Message Researcher");
    await input.fill("Send this observation once");
    await page.locator("form.composer").evaluate((form) => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    await expect(input).toBeDisabled();
    accepted.release();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    expect(commands).toBe(1);
  } finally {
    accepted.release();
    await page.close();
    await f.close();
  }
});

test("retrying after a lost message response uses the same request ID", async ({
  page,
}) => {
  const f = await connectionFixture();
  const requestIds: string[] = [];
  try {
    await page.route("**/api/commands", async (route) => {
      requestIds.push(route.request().postDataJSON().request_id);
      const response = await route.fetch();
      if (requestIds.length === 1) await route.abort();
      else await route.fulfill({ response });
    });
    await page.goto(f.url);
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    const input = page.getByLabel("Message Researcher");
    const send = page.getByRole("button", { name: "Send message" });
    const message = "Tell the Researcher once";
    await input.fill(message);
    await send.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue(message);
    await send.click();
    await expect(input).toHaveValue("");
    expect(requestIds).toEqual([expect.any(String), requestIds[0]]);
    expect(f.store.messages(f.research.research_id, true)).toHaveLength(1);

    await input.fill(message);
    await send.click();
    await expect(input).toHaveValue("");
    expect(requestIds[2]).not.toBe(requestIds[0]);
    expect(f.store.messages(f.research.research_id, true)).toHaveLength(2);
  } finally {
    await page.close();
    await f.close();
  }
});

test("pending human input stays literal while Worker notifications render Markdown", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  const text =
    "# Task\n\n**literal input**\n<assignment>\nKeep this text\n</assignment>";
  try {
    fixture.service.message(text, "queue", "literal-human");
    fixture.store.mutate(fixture.research.research_id, "message_queued", (m) =>
      fixture.store.saveMessage(m, {
        message_id: "worker-notification",
        research_id: fixture.research.research_id,
        role: "researcher",
        worker_id: null,
        kind: "worker_report",
        text: "**Worker notification**",
        mode: "queue",
        created_at: Date.now(),
        acknowledged_at: null,
      }),
    );
    await page.goto(fixture.url);
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    const human = page
      .locator(".pending-message")
      .filter({ hasText: "Pending delivery · user" });
    await expect(human.locator(".session-user-text")).toHaveText(text);
    await expect(human.locator("h1, strong, assignment")).toHaveCount(0);
    const notification = page
      .locator(".pending-message")
      .filter({ hasText: "Pending delivery · worker report" });
    await expect(notification.locator("strong")).toHaveText(
      "Worker notification",
    );
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("superseded history failures do not block the next cursor; Live waits for a verified refresh", async ({
  page,
}) => {
  const f = await connectionFixture();
  const first = gate(),
    refresh = gate();
  try {
    f.service.message("Second event", "queue", "second");
    f.service.message("Third event", "queue", "third");
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    const history = timeline(page);
    let started = false;
    await page.route("**/api/snapshot?as_of=1", async (route) => {
      started = true;
      await first.promise;
      await route.fulfill({
        status: 503,
        json: { error: "Superseded frame failed" },
      });
    });
    await history.slider.fill("1");
    await expect.poll(() => started).toBe(true);
    await history.slider.fill("2");
    first.release();
    await history.loaded(2);
    await expect(page.getByRole("alert")).toHaveCount(0);

    f.service.message("Latest live observation", "queue", "latest");
    await expect(history.slider).toHaveAttribute("max", "4");
    await history.loaded(2); // SSE must not replace the historical picture.
    await page.route(isLiveSnapshotRequest, async (route) => {
      await refresh.promise;
      await route.fulfill({ response: await route.fetch() });
    });
    await history.live();
    await expect(
      page.getByRole("button", { name: "Pause", exact: true }),
    ).toBeDisabled();
    refresh.release();
    await expect(
      page.getByRole("button", { name: "Pause", exact: true }),
    ).toBeEnabled();
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    await expect(page.locator(".pending-message")).toContainText([
      "Second event",
      "Third event",
      "Latest live observation",
    ]);
  } finally {
    first.release();
    refresh.release();
    await page.close();
    await f.close();
  }
});

test("global history and session replacement reset pagination without leaking another session's records", async ({
  page,
}) => {
  const f = await connectionFixture();
  const publish = (name: string, count: number) => {
    const ref = writeSessionFile(
      join(f.root, name + ".jsonl"),
      Array.from({ length: count }, (_, i) => ({
        type: "message",
        id: String(i),
        parentId: i ? String(i - 1) : null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: {
          role: "user",
          content: `${name} message ${i}`,
          timestamp: 0,
        },
      })),
    );
    return f.store.mutate(f.research.research_id, "session_updated", (m) => {
      m.research.researcher_session = ref;
    }).seq;
  };
  try {
    const earlier = publish("original", 150);
    const later = publish("original", 160);
    await page.goto(f.url);
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    const history = timeline(page);
    const log = page.locator(".session-log");
    const fullHistory = page.getByRole("button", {
      name: "Full History",
      exact: true,
    });
    await fullHistory.click();
    await scrollForEarlierMessages(page);
    await expect(log).toContainText("original message 0");
    // Moving away and back enters replay at the current sequence. Filling a
    // range with its existing value would not dispatch a change event.
    await history.slider.press("ArrowLeft");
    await history.slider.press("ArrowRight");
    await history.loaded(later);
    await expect(fullHistory).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await expect(log).not.toContainText("original message 0");
    await history.slider.fill(String(earlier));
    await history.loaded(earlier);
    await expect(fullHistory).toHaveAttribute("aria-pressed", "true");
    await expect(log).toContainText("original message 149");
    await scrollForEarlierMessages(page);
    await expect(log).toContainText("original message 0");
    await history.slider.fill(String(later));
    await history.loaded(later);
    await expect(log).toContainText("original message 159");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await scrollForEarlierMessages(page);
    await expect(page.locator(".session-history-notice")).toBeVisible();
    await history.live();
    await expect(fullHistory).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await scrollForEarlierMessages(page);
    publish("replacement", 1);
    await expect(log).toContainText("replacement message 0");
    await expect(log).not.toContainText("original message");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await expect(fullHistory).toHaveAttribute("aria-pressed", "true");
  } finally {
    await page.close();
    await f.close();
  }
});

test("new worker count includes the first Worker and stays separate from replay", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Population" }).click();
    addWorker(f, "firstworker");
    const notice = page.getByRole("button", {
      name: /new workers · dismiss/,
    });
    await expect(notice).toHaveText("1 new workers · dismiss");
    const history = timeline(page);
    await history.slider.fill("1");
    await history.loaded(1);
    addWorker(f, "secondworker");
    await expect(history.slider).toHaveAttribute("max", "3");
    await expect(notice).toHaveCount(0);
    await history.live();
    await expect(notice).toHaveText("2 new workers · dismiss");
    await notice.click();
    await expect(notice).toHaveCount(0);
  } finally {
    await page.close();
    await f.close();
  }
});

test("rewinding a conversation hides later messages and prompts while its earlier page loads", async ({
  page,
}) => {
  const f = await connectionFixture();
  const delay = gate();
  const earlierPrompt: SessionEntry = {
    type: "custom",
    id: "earlier-prompt",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType: "evoresearch.system_prompt",
    data: "Earlier role instructions",
  };
  const earlierMessage: SessionEntry = {
    type: "message",
    id: "earlier-message",
    parentId: "earlier-prompt",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "user",
      content: "Earlier conversation evidence",
      timestamp: 0,
    },
  };
  const entries: SessionEntry[] = [earlierPrompt, earlierMessage];
  const publish = () => {
    const session = writeSessionFile(join(f.root, "rewind.jsonl"), entries);
    return f.store.mutate(f.research.research_id, "session_updated", (m) => {
      m.research.researcher_session = session;
    }).seq;
  };
  try {
    const earlier = publish();
    entries.push(
      {
        ...earlierPrompt,
        id: "later-prompt",
        parentId: "earlier-message",
        data: "Later role instructions",
      },
      {
        ...earlierMessage,
        id: "later-message",
        parentId: "later-prompt",
        message: {
          role: "user",
          content: "Later conversation evidence",
          timestamp: 0,
        },
      },
    );
    const later = publish();
    f.service.message(
      "Latest event after the saved conversation",
      "queue",
      "rewind-latest",
    );
    await page.goto(f.url);
    await page.locator('.react-flow__node[data-id="researcher"]').click();
    const history = timeline(page);
    const log = page.locator(".session-log");
    await history.slider.fill(String(later));
    await history.loaded(later);
    await expect(log).toContainText("Later conversation evidence");
    await expect(page.locator(".agent-system-prompt")).toContainText(
      "Later role instructions",
    );
    let loading = false;
    await page.route("**/api/session-log?**", async (route) => {
      if (
        new URL(route.request().url()).searchParams.get("as_of") ===
        String(earlier)
      ) {
        loading = true;
        await delay.promise;
      }
      await route.fulfill({ response: await route.fetch() });
    });
    await history.slider.fill(String(earlier));
    await history.loaded(earlier);
    await expect.poll(() => loading).toBe(true);
    await expect(log).not.toContainText("Later conversation evidence");
    await expect(page.locator(".agent-system-prompt")).not.toContainText(
      "Later role instructions",
    );
    delay.release();
    await expect(log).toContainText("Earlier conversation evidence");
    await expect(log).not.toContainText("Later conversation evidence");
    await expect(page.locator(".agent-system-prompt")).toContainText(
      "Earlier role instructions",
    );
  } finally {
    delay.release();
    await page.close();
    await f.close();
  }
});

test("Population nodes open details by keyboard without overriding descendant buttons", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    addWorker(f, "keyboardworker");
    await page.goto(f.url);
    await page.getByRole("link", { name: "Population" }).click();
    const workerNode = page.locator(
      '.population-canvas .react-flow__node[data-id="keyboardworker"]',
    );
    await expect(workerNode).toBeVisible();
    await workerNode.focus();
    await expect(workerNode).toBeFocused();
    await workerNode.press("Enter");
    await expect(page.locator(".side-drawer.detail")).toContainText(
      "keyboardworker",
    );
    await page
      .getByRole("button", { name: "Close details", exact: true })
      .click();
    const toggle = page.getByRole("button", {
      name: "Hide 1 descendant Worker of baseline",
    });
    await toggle.press("Space");
    await expect(workerNode).toHaveCount(0);
    await expect(page.locator(".side-drawer.detail")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Show 1 descendant Worker of baseline" })
      .press("Enter");
    await expect(workerNode).toBeVisible();
    await expect(page.locator(".side-drawer.detail")).toHaveCount(0);
    await workerNode.press("Space");
    await expect(page.locator(".side-drawer.detail")).toContainText(
      "keyboardworker",
    );
  } finally {
    await page.close();
    await f.close();
  }
});

test("expanded live logs refresh without events and history never leaks later output", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    const worker = addWorker(f, "logworker");
    const logPath = join(f.root, "execution.log");
    writeFileSync(logPath, "FIRST OUTPUT");
    const run: Evaluation = {
      evaluation_id: "logrun",
      research_id: f.research.research_id,
      worker_id: worker.worker_id,
      run_number: 1,
      output_directory: f.root,
      code_commit: worker.parent_commit,
      output_commit: null,
      archive_error: null,
      command: "evaluate",
      status: "running",
      created_at: Date.now(),
      finished_at: null,
      pid: null,
      process_start_identity: null,
      exit_code: null,
      metrics: null,
      log_path: logPath,
      error: null,
    };
    const frame = f.store.mutate(
      f.research.research_id,
      "evaluation_started",
      (m) => f.store.saveEvaluation(m, run),
    ).seq;
    let reads = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/artifact?")) reads++;
    });
    await page.goto(f.url);
    await page.getByRole("link", { name: "Population" }).click();
    await page.locator('.react-flow__node[data-id="logworker"]').click();
    await page.getByRole("button", { name: "Runs", exact: true }).click();
    const card = page.getByRole("article", { name: "run-1", exact: true });
    await card.locator("summary").click();
    await expect(card).toContainText("FIRST OUTPUT");
    writeFileSync(logPath, "SECOND OUTPUT");
    await expect(card).toContainText("SECOND OUTPUT");
    expect(f.service.research().state_version).toBe(frame);
    await card.locator("summary").click();
    const collapsedReads = reads;
    await page.waitForTimeout(1200);
    expect(reads).toBe(collapsedReads);
    await card.locator("summary").click();
    await expect(card).toContainText("SECOND OUTPUT");
    const history = timeline(page);
    await history.slider.fill(String(frame - 1));
    await history.loaded(frame - 1);
    await history.slider.fill(String(frame));
    await history.loaded(frame);
    await card.locator("summary").click();
    await expect(card).toContainText("not saved for this historical point");
    await expect(card).not.toContainText("SECOND OUTPUT");
    const historicalReads = reads;
    await page.waitForTimeout(1200);
    expect(reads).toBe(historicalReads);
    await history.live();
    await expect(card).toContainText("SECOND OUTPUT");
  } finally {
    await f.close();
  }
});

test("replay keeps the actual connection label and stops live animation", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    addWorker(f, "recordedworker");
    const running = f.service.research().state_version;
    f.stop();
    await page.goto(f.url);
    await expect(
      page.getByText("Saved research · read only", { exact: true }),
    ).toBeVisible();
    const history = timeline(page);
    await history.slider.fill(String(running));
    await history.loaded(running);
    await expect(
      page.getByText("Saved research · read only", { exact: true }),
    ).toBeVisible();
    const dot = page.locator(
      '.react-flow__node[data-id="recordedworker"] .status-dot',
    );
    await expect(dot).toHaveAttribute("data-live", "true");
    expect(
      await dot.evaluate((el) => getComputedStyle(el, "::after").animationName),
    ).toBe("none");
    const edge = page.locator(".react-flow__edge.animated path").first();
    expect(
      await edge.evaluate((el) => getComputedStyle(el).animationName),
    ).toBe("none");
  } finally {
    await page.close();
    await f.close();
  }
});

test("an older in-flight snapshot cannot restore running controls after a stop notification", async ({
  page,
}) => {
  const f = await connectionFixture();
  const delay = gate();
  let captured = false;
  try {
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.route(isLiveSnapshotRequest, async (route) => {
      const response = await route.fetch();
      if (!captured) {
        captured = true;
        await delay.promise;
      }
      await route.fulfill({ response });
    });
    f.service.message("Pending refresh", "queue", "refresh-race");
    await expect.poll(() => captured).toBe(true);
    f.stop();
    // Let the SSE stream announce the newer sequence while the old response is held.
    await page.waitForTimeout(1100);
    delay.release();
    await expect(
      page.getByText("Saved research · read only", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(".topbar .badge")).toHaveText("stopped");
    await expect(page.locator(".topbar button")).toBeDisabled();
    await page.waitForTimeout(1100);
    await expect(page.locator(".topbar .badge")).toHaveText("stopped");
  } finally {
    delay.release();
    await page.close();
    await f.close();
  }
});

test("interrupted runs expose their best-effort log without polling in live, stopped or historical views", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    const worker = addWorker(f, "interruptedworker");
    const logPath = join(f.root, "interrupted.log");
    writeFileSync(logPath, "LAST PARTIAL OUTPUT");
    const run: Evaluation = {
      evaluation_id: "interruptedrun",
      research_id: f.research.research_id,
      worker_id: worker.worker_id,
      run_number: 1,
      output_directory: f.root,
      code_commit: worker.parent_commit,
      output_commit: null,
      archive_error: null,
      command: "evaluate",
      status: "unknown",
      created_at: Date.now(),
      finished_at: null,
      pid: null,
      process_start_identity: null,
      exit_code: null,
      metrics: null,
      log_path: logPath,
      error: "Interrupted; outcome unknown",
    };
    const unfinished = f.store.mutate(
      f.research.research_id,
      "evaluation_interrupted",
      (m) => f.store.saveEvaluation(m, run),
    ).seq;
    let reads = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/artifact?")) reads++;
    });
    await page.goto(f.url);
    await page.getByRole("link", { name: "Population" }).click();
    await page
      .locator('.react-flow__node[data-id="interruptedworker"]')
      .click();
    await page.getByRole("button", { name: "Runs", exact: true }).click();
    const card = page.getByRole("article", { name: "run-1", exact: true });
    await card.locator("summary").click();
    await expect(card).toContainText("LAST PARTIAL OUTPUT");
    const finalReads = reads;
    await page.waitForTimeout(1200);
    expect(reads).toBe(finalReads);
    f.stop();
    await expect(page.locator(".topbar .badge")).toHaveText("stopped");
    await page.waitForTimeout(1200);
    expect(reads).toBe(finalReads);
    const history = timeline(page);
    await history.slider.fill(String(unfinished));
    await history.loaded(unfinished);
    await expect(card).toContainText("not saved for this historical point");
    await expect(card).not.toContainText("LAST PARTIAL OUTPUT");
    await history.slider.fill(String(unfinished + 1));
    await history.loaded(unfinished + 1);
    await expect(card).toContainText("LAST PARTIAL OUTPUT");
    const historicalReads = reads;
    await page.waitForTimeout(1200);
    expect(reads).toBe(historicalReads);
  } finally {
    await page.close();
    await f.close();
  }
});

test("artifact loading keeps earlier verified content during forward updates", async ({
  page,
}) => {
  const f = await connectionFixture();
  const delay = gate();
  try {
    const worker = addWorker(f, "firstartifact");
    f.store.mutate(f.research.research_id, "worker_changed", (m) =>
      f.store.saveWorker(m, {
        ...worker,
        status: "abandoned",
        finished_at: Date.now(),
        report: {
          file_path: join(f.root, "report.md"),
          content: "firstartifact report",
        },
        final_commit: "a".repeat(40),
      }),
    );
    addWorker(f, "secondartifact");
    const firstFrame = f.service.research().state_version;
    let loading = false;
    await page.route("**/api/artifact?**", async (route) => {
      const query = new URL(route.request().url()).searchParams;
      expect(query.get("kind")).toBe("report");
      if (Number(query.get("as_of")) > firstFrame) {
        loading = true;
        await delay.promise;
      }
      await route.fulfill({ json: { text: "firstartifact report" } });
    });
    await page.goto(f.url);
    await page.getByRole("link", { name: "Population" }).click();
    await page.locator('.react-flow__node[data-id="firstartifact"]').click();
    await page.getByRole("button", { name: "Report", exact: true }).click();
    const body = page.locator(".side-drawer.detail .detail-body");
    await expect(body).toContainText("firstartifact");
    f.service.message("New event", "queue", "artifact-next");
    await expect.poll(() => loading).toBe(true);
    await expect(body).toContainText("firstartifact");
    await expect(page.locator(".artifact-loading")).toHaveCount(0);
    delay.release();
    await timeline(page).slider.fill(String(firstFrame - 1));
    await timeline(page).loaded(firstFrame - 1);
    await page.getByRole("button", { name: "Close details" }).click();
    await page.locator('.react-flow__node[data-id="firstartifact"]').click();
    await page.getByRole("button", { name: "Report", exact: true }).click();
    await expect(body).toContainText("firstartifact");
  } finally {
    delay.release();
    await page.close();
    await f.close();
  }
});

test("Worker details use the recorded assignment and keep empty tabs without artifact requests", async ({
  page,
}) => {
  const f = await connectionFixture();
  let artifactReads = 0;
  try {
    addWorker(f, "firstassignment");
    const earlier = f.service.research().state_version;
    addWorker(f, "secondassignment");
    await page.route("**/api/artifact?**", async (route) => {
      artifactReads++;
      await route.abort();
    });
    await page.goto(f.url);
    await page.getByRole("link", { name: "Population" }).click();
    const body = page.locator(".side-drawer.detail .detail-body");
    await page.locator('.react-flow__node[data-id="firstassignment"]').click();
    await page.getByRole("button", { name: "Assignment", exact: true }).click();
    await expect(body).toHaveText("firstassignment");
    await page.locator('.react-flow__node[data-id="secondassignment"]').click();
    await page.getByRole("button", { name: "Assignment", exact: true }).click();
    await expect(body).toHaveText("secondassignment");
    await page.locator('.react-flow__node[data-id="firstassignment"]').click();
    const history = timeline(page);
    for (const section of ["Metrics", "Report", "Result"]) {
      const tab = page.getByRole("button", { name: section, exact: true });
      await tab.click();
      await expect(body).toHaveText(
        section === "Report"
          ? "No report at this point."
          : "No result at this point.",
      );
      await history.slider.fill(String(earlier));
      await history.loaded(earlier);
      await expect(tab).toHaveAttribute("aria-pressed", "true");
      await history.live();
      await expect(tab).toHaveAttribute("aria-pressed", "true");
    }
    expect(artifactReads).toBe(0);
  } finally {
    await page.close();
    await f.close();
  }
});

test("Results keeps metric and axis choices when entering and leaving history", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    f.service.message("Second event", "queue", "results-history");
    await page.goto(f.url);
    await page.getByRole("link", { name: "Results" }).click();
    const metric = page.getByRole("checkbox", { name: /^loss/ });
    await metric.uncheck();
    const countAxis = page.getByRole("button", {
      name: "Measured workers",
      exact: true,
    });
    await countAxis.click();
    const history = timeline(page);
    await history.slider.fill("1");
    await history.loaded(1);
    await expect(metric).not.toBeChecked();
    await expect(countAxis).toHaveAttribute("aria-pressed", "true");
    await history.live();
    await expect(metric).not.toBeChecked();
    await expect(countAxis).toHaveAttribute("aria-pressed", "true");
  } finally {
    await page.close();
    await f.close();
  }
});

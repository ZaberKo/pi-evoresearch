import { test, expect, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Evaluation, Review, Worker } from "../../src/protocol/index.js";
import { writeSessionFile } from "../support/session-file.js";
import { connectionFixture } from "./connection-fixture.js";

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
    candidate_commit: null,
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
      run_boundary: 0,
      status: "completed",
      decision: "approved",
      candidate_commit: "a".repeat(40),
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
        candidate_commit: "b".repeat(40),
        feedback: "",
        session: null,
        created_at: 3,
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
    await page.route("**/api/snapshot", async (route) => {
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
    await history.slider.fill(String(earlier));
    await history.loaded(earlier);
    await expect(log).toContainText("original message 149");
    await page.getByRole("button", { name: /Show earlier/ }).click();
    await expect(log).toContainText("original message 0");
    await history.slider.fill(String(later));
    await history.loaded(later);
    await expect(log).toContainText("original message 159");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await page.getByRole("button", { name: /Show earlier/ }).click();
    await expect(page.locator(".session-history-notice")).toBeVisible();
    await history.live();
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
    await page.getByRole("button", { name: /Show earlier/ }).click();
    publish("replacement", 1);
    await expect(log).toContainText("replacement message 0");
    await expect(log).not.toContainText("original message");
    await expect(page.locator(".session-history-notice")).toHaveCount(0);
  } finally {
    await page.close();
    await f.close();
  }
});

test("new candidate count includes the first Worker and stays separate from replay", async ({
  page,
}) => {
  const f = await connectionFixture();
  try {
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Population" }).click();
    addWorker(f, "firstworker");
    const notice = page.getByRole("button", {
      name: /new candidates · dismiss/,
    });
    await expect(notice).toHaveText("1 new candidates · dismiss");
    const history = timeline(page);
    await history.slider.fill("1");
    await history.loaded(1);
    addWorker(f, "secondworker");
    await expect(history.slider).toHaveAttribute("max", "3");
    await expect(notice).toHaveCount(0);
    await history.live();
    await expect(notice).toHaveText("2 new candidates · dismiss");
    await notice.click();
    await expect(notice).toHaveCount(0);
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
      candidate_commit: worker.parent_commit,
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

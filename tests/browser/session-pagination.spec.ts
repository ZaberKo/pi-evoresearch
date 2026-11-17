import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { writeSessionFile } from "../support/session-file.js";
import { connectionFixture } from "./connection-fixture.js";
import { scrollForEarlierMessages } from "./session-scroll.js";

test("scrolling at the top loads earlier messages and retries without duplicating entries during live updates", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let olderRequests = 0;
  let updates: ReturnType<typeof setInterval> | undefined;
  try {
    await page.route("**/api/session-log?*", async (route) => {
      const before = new URL(route.request().url()).searchParams.get("before");
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (before && ++olderRequests === 1) {
        await route.fulfill({
          status: 503,
          json: { error: "Older page unavailable" },
        });
        return;
      }
      await route.fulfill({
        json: {
          model: null,
          display: null,
          path: null,
          system_prompt: null,
          entries: [
            {
              id: before ? "older" : "recent",
              message: {
                role: "user",
                content: before ? "Older record" : "Recent record",
              },
            },
          ],
          total: 101,
          next_before: before ? null : 1,
        },
      });
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 80);
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(
      page.getByText("Recent record", { exact: true }),
    ).toBeVisible();
    expect(olderRequests).toBe(0);
    await scrollForEarlierMessages(page);
    await expect(
      page.getByText("Older page unavailable", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Retry earlier messages" }).click();
    await expect(page.getByText("Older record", { exact: true })).toBeVisible();
    await expect(page.getByText("Recent record", { exact: true })).toHaveCount(
      1,
    );
    expect(olderRequests).toBe(2);
    await expect(
      page.getByText("Older page unavailable", { exact: true }),
    ).toHaveCount(0);
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

test("older pages keep the same message in view when new pending messages arrive", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let olderRequests = 0;
  try {
    const session = writeSessionFile(
      join(fixture.root, "long-conversation.jsonl"),
      Array.from({ length: 240 }, (_, index) => ({
        type: "message",
        id: String(index),
        parentId: index ? String(index - 1) : null,
        message: { role: "user", content: "Recorded message " + index },
      })),
    );
    fixture.store.mutate(
      fixture.research.research_id,
      "session_updated",
      (m) => {
        m.research.researcher_session = session;
      },
    );
    await page.route("**/api/session-log?*", async (route) => {
      if (new URL(route.request().url()).searchParams.has("before")) {
        olderRequests++;
        await gate;
      }
      await route.fulfill({ response: await route.fetch() });
    });
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    const log = page.getByRole("region", { name: "Conversation messages" });
    const first = log.getByText("Recorded message 140", { exact: true });
    await expect(first).toBeAttached();
    await log.evaluate((node) => {
      node.scrollTop = 0;
    });
    await expect(
      log.getByText("Scroll up for earlier messages"),
    ).toBeInViewport();
    expect(olderRequests).toBe(0);
    const offset = () =>
      first.evaluate((node) => {
        const bounds = node.closest(".session-log")!.getBoundingClientRect();
        return Math.round(node.getBoundingClientRect().top - bounds.top);
      });
    const initialOffset = await offset();
    await log.press("ArrowUp");
    await expect.poll(() => olderRequests).toBe(1);
    fixture.service.message("New pending message", "queue", "new-pending");
    await expect(
      log.getByText("New pending message", { exact: true }),
    ).toBeAttached();
    await expect.poll(offset).toBe(initialOffset);
    release();
    await expect(
      log.getByText("Recorded message 40", { exact: true }),
    ).toBeAttached();
    await expect.poll(offset).toBe(initialOffset);
    expect(olderRequests).toBe(1);
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

test("replay reuses unchanged conversation records and waits for playback to stop before paging", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reads: URLSearchParams[] = [];
  try {
    const session = writeSessionFile(
      join(fixture.root, "replay-conversation.jsonl"),
      Array.from({ length: 150 }, (_, index) => ({
        type: "message",
        id: String(index),
        parentId: index ? String(index - 1) : null,
        message: { role: "user", content: "Replay message " + index },
      })),
    );
    const { seq: earlier } = fixture.store.mutate(
      fixture.research.research_id,
      "session_updated",
      (m) => {
        m.research.researcher_session = session;
      },
    );
    const { seq: later } = fixture.store.mutate(
      fixture.research.research_id,
      "unrelated",
      (m) => {
        m.research.researcher_refresh_count++;
      },
    );
    await page.route(`**/api/snapshot?as_of=${later}`, async (route) => {
      await gate;
      await route.fulfill({ response: await route.fetch() });
    });
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/session-log") reads.push(url.searchParams);
    });
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(
      page.getByText("Replay message 149", { exact: true }),
    ).toBeAttached();
    const bar = page.getByRole("group", { name: "Recorded history" });
    const log = page.getByRole("region", { name: "Conversation messages" });
    await bar
      .getByRole("slider", { name: "History event sequence" })
      .fill(String(earlier));
    await expect(bar).toContainText(`Historical state · sequence ${earlier} ·`);
    await bar.getByRole("button", { name: "Play recorded history" }).click();
    await expect(
      bar.getByRole("button", { name: "Pause replay" }),
    ).toBeVisible();
    await scrollForEarlierMessages(page);
    expect(reads).toHaveLength(1);
    release();
    await expect(bar).toContainText(`Historical state · sequence ${later} ·`);
    await expect(bar.getByRole("button", { name: "Pause replay" })).toHaveCount(
      0,
    );
    expect(reads).toHaveLength(1);
    await log.press("ArrowUp");
    await expect(
      log.getByText("Replay message 0", { exact: true }),
    ).toBeAttached();
    expect(reads.filter((query) => query.has("before"))).toHaveLength(1);
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

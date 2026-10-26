import { expect, test } from "@playwright/test";
import { connectionFixture } from "./connection-fixture.js";

test("retries the failed event without moving the history cursor or resuming live", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let failing = true;
  let attempts = 0;
  try {
    for (let i = 0; i < 3; i++)
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    const latest = fixture.service.research().state_version;
    await page.route("**/api/snapshot?as_of=*", async (route) => {
      const cursor = Number(
        new URL(route.request().url()).searchParams.get("as_of"),
      );
      if (cursor === latest) {
        attempts++;
        if (failing) {
          await route.fulfill({
            status: 503,
            json: { error: "History temporarily unavailable" },
          });
          return;
        }
      }
      await route.continue();
    });
    await page.goto(fixture.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    const timeline = page.getByRole("slider", {
      name: "History event sequence",
    });
    const shown = page.locator(".history-bar .visually-hidden");
    await timeline.fill("1");
    await expect(shown).toContainText("sequence 1 ·");
    await timeline.fill(String(latest));
    await expect(
      page.getByText("History temporarily unavailable", { exact: true }),
    ).toBeVisible();
    await expect(shown).toContainText("sequence 1 ·");
    const retry = page.getByRole("button", {
      name: "Retry loading this event",
    });
    await expect(retry).toBeEnabled();
    await page.getByRole("button", { name: "Dismiss error" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(retry).toBeEnabled();

    // A second failure remains explicitly retryable, without a retry loop.
    await retry.click();
    await expect.poll(() => attempts).toBe(2);
    await expect(retry).toBeEnabled();
    failing = false;
    await retry.click();
    await expect(shown).toContainText(`sequence ${latest} ·`);
    await expect(timeline).toHaveValue(String(latest));
    await expect(retry).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Return to current state" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Play recorded history" }),
    ).toBeDisabled();
    expect(attempts).toBe(3);
  } finally {
    await page.close();
    await fixture.close();
  }
});

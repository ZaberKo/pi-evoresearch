import { expect, test } from "@playwright/test";
import { connectionFixture } from "./connection-fixture.js";
import { llmRequests } from "../../src/store/schema.js";

test("slow live snapshots keep advancing and do not strand send or Return to live", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let updates: ReturnType<typeof setInterval> | undefined;
  try {
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    const slider = page.getByRole("slider", {
      name: "History event sequence",
    });
    const initial = Number(await slider.getAttribute("max"));
    // The server captures the frame before the delayed response arrives. New
    // events continually overtake it, so no read can reach the latest notice.
    await page.route("**/api/snapshot", async (route) => {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 350));
      await route.fulfill({ response }).catch(() => undefined);
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 60);
    await expect
      .poll(async () => Number(await slider.getAttribute("max")), {
        timeout: 2000,
      })
      .toBeGreaterThan(initial);

    const composer = page.getByRole("textbox", {
      name: "Message Researcher",
    });
    await composer.fill("A message during continuous events");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(composer).toHaveValue("", { timeout: 2000 });
    await expect(composer).toBeEnabled();

    await slider.fill(String(initial));
    await expect(composer).toBeDisabled();
    await page.getByRole("button", { name: "Return to current state" }).click();
    await expect(composer).toBeEnabled({ timeout: 2000 });
    expect(fixture.service.research().state_version).toBeGreaterThan(initial);
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

test("returning to Live keeps runtime updates received during a same-event snapshot", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    fixture.store.mutate(
      fixture.research.research_id,
      "research_changed",
      (m) => {
        m.research.researcher_refresh_count++;
      },
    );
    await page.goto(fixture.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    const requests = page
      .locator(".stat")
      .filter({ hasText: "LLM REQUESTS" })
      .locator("strong");
    await expect(requests).toContainText("0 /");
    await page
      .getByRole("slider", { name: "History event sequence" })
      .press("Home");
    await expect(requests).toHaveText("—");

    let sampled!: () => void;
    const captured = new Promise<void>((resolve) => {
      sampled = resolve;
    });
    await page.route(
      (url) =>
        url.pathname === "/api/snapshot" && !url.searchParams.has("as_of"),
      async (route) => {
        const response = await route.fetch();
        sampled();
        await delayed;
        await route.fulfill({ response });
      },
    );
    await page.getByRole("button", { name: "Return to current state" }).click();
    await captured;
    fixture.store.orm
      .insert(llmRequests)
      .values({
        id: "same-event-request",
        research_id: fixture.research.research_id,
        owner_pid: process.pid,
        owner_start_identity: "fixture",
        source: "researcher",
        status: "active",
        created_at: Date.now(),
      })
      .run();
    await expect(requests).toContainText("1 /");

    // Wait for Return to Live to finish applying the older HTTP response.
    const refresh = page.locator(".workspace-content");
    await expect(refresh).toHaveAttribute("aria-busy", "true");
    release();
    await expect(refresh).toHaveAttribute("aria-busy", "false");
    await expect(requests).toContainText("1 /");
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

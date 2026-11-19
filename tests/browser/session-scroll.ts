import { expect, type Page } from "@playwright/test";

export async function scrollForEarlierMessages(page: Page) {
  const log = page.getByRole("region", { name: "Conversation messages" });
  await expect(log.getByText("Scroll up for earlier messages")).toBeVisible();
  await log.press("Home");
  await expect
    .poll(() => log.evaluate((element) => element.scrollTop))
    .toBeLessThanOrEqual(1);
  await log.press("ArrowUp");
}

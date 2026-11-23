import { expect, type Page } from "@playwright/test";
import { isLiveSnapshotRequest } from "./connection-fixture.js";

/** An accepted command must not become a resendable draft after a read failure. */
export async function checkAcceptedCommandRefreshFailure(page: Page) {
  const input = page.getByLabel("Message Researcher");
  const send = page.getByRole("button", { name: "Send message" });
  const commands = "**/api/commands";
  let accepted = 0;
  await page.route(isLiveSnapshotRequest, (route) =>
    accepted
      ? route.fulfill({
          status: 503,
          json: { error: "Snapshot temporarily unavailable" },
        })
      : route.continue(),
  );
  await page.route(commands, (route) => {
    accepted++;
    return route.fulfill({ json: { commit_seq: 1 } });
  });
  try {
    await input.fill("/plugin-command once");
    await send.click();
    await expect(input).toHaveValue("");
    await expect(
      page.getByText(
        "Command accepted, but refreshing the view failed: Snapshot temporarily unavailable",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(send).toBeDisabled();
    expect(accepted).toBe(1);
  } finally {
    await page.unroute(isLiveSnapshotRequest);
    await page.unroute(commands);
  }
}

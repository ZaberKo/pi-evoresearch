import { test, expect } from "@playwright/test";
import {
  connectionFixture as fixture,
  isLiveSnapshotRequest,
} from "./connection-fixture.js";
test("fits the Agents canvas on wide desktops and uses consistent node scale and visible legends", async ({
  page,
}, testInfo) => {
  const f = await fixture();
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto(f.url);
    const canvas = page.getByLabel("Agent delegation canvas");
    const agent = canvas.locator(".agent-node").first();
    const history = page.getByRole("group", { name: "Recorded history" });
    await expect(agent).toBeVisible();
    for (const viewport of [
      { width: 3840, height: 2160 },
      { width: 1920, height: 960 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(agent).toBeInViewport({ ratio: 1 });
      await expect
        .poll(async () => {
          const frame = await canvas.boundingBox();
          const bar = await history.boundingBox();
          return frame && bar ? frame.y + frame.height <= bar.y + 1 : false;
        })
        .toBe(true);
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollHeight <= innerHeight + 1,
          ),
        )
        .toBe(true);
    }
    await page.setViewportSize({ width: 1920, height: 960 });
    await expect(agent).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("agents-wide.png") });
    const agentWidth = await agent.evaluate(
      (element) => getComputedStyle(element).width,
    );
    await expect
      .poll(async () => (await agent.boundingBox())?.width)
      .toBeCloseTo(264, 1);
    await page.getByRole("link", { name: "Population", exact: false }).click();
    const candidate = page.locator(".population-canvas .candidate").first();
    await expect(candidate).toBeVisible();
    expect(
      await candidate.evaluate((element) => getComputedStyle(element).width),
    ).toBe(agentWidth);
    await expect
      .poll(async () => (await candidate.boundingBox())?.width)
      .toBeCloseTo(264, 1);
    const legend = page.locator(".legend-edge:not(.highlighted)");
    for (const theme of ["dark", "light"] as const) {
      if (theme === "light")
        await page
          .getByRole("button", { name: "Switch to light theme" })
          .click();
      expect(
        await legend.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      ).not.toBe("rgba(0, 0, 0, 0)");
    }
    await page.getByRole("link", { name: "Results", exact: false }).click();
    const explanation = page.getByText(
      "Each point is a measured result; the step line traces the best value so far. The rose point at the start is the baseline.",
      { exact: true },
    );
    await expect(explanation).toHaveCount(1);
    await expect(page.locator(".chart-grid")).not.toContainText("step line");
    await expect(page.locator(".chart-grid .chart-description")).toHaveText([
      "Loss",
    ]);
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page.getByText("Research instructions", { exact: true }).click();
    await expect(page.locator(".research-instructions")).toHaveAttribute(
      "open",
      "",
    );
    await expect(canvas).toBeVisible();
    await page.getByText("Research instructions", { exact: true }).click();
    await page.setViewportSize({ width: 960, height: 640 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollHeight > innerHeight,
        ),
      )
      .toBe(true);
  } finally {
    await f.close();
  }
});

test("recovers after the first connection handshake has a transient network failure", async ({
  page,
}) => {
  const f = await fixture();
  let metaRequests = 0;
  try {
    await page.route("**/api/meta", (route) =>
      ++metaRequests === 1 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 8000,
    });
    expect(metaRequests).toBeGreaterThanOrEqual(2);
  } finally {
    await page.close();
    await f.close();
  }
});
test("keeps retrying if the first reconnect handshake also fails", async ({
  page,
}) => {
  const f = await fixture();
  let metaRequests = 0,
    streams = 0;
  try {
    await page.route("**/api/meta", (route) =>
      ++metaRequests === 2 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.route("**/api/events?*", (route) =>
      ++streams === 1 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    expect(metaRequests).toBeGreaterThanOrEqual(3);
  } finally {
    await page.close();
    await f.close();
  }
});

test("retries the initial snapshot after a temporary transport failure", async ({
  page,
}) => {
  const f = await fixture();
  let snapshotRequests = 0;
  try {
    await page.route(isLiveSnapshotRequest, (route) =>
      ++snapshotRequests === 1
        ? route.abort("connectionfailed")
        : route.continue(),
    );
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 8000,
    });
    expect(snapshotRequests).toBeGreaterThanOrEqual(2);
    expect(new URL(page.url()).hash).toBe("");
  } finally {
    await page.close();
    await f.close();
  }
});
test("recovers live updates when an event-triggered snapshot returns a temporary server error", async ({
  page,
}) => {
  const f = await fixture();
  let snapshotRequests = 0;
  try {
    await page.route(isLiveSnapshotRequest, (route) =>
      ++snapshotRequests === 2
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Temporarily unavailable" }),
          })
        : route.continue(),
    );
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    f.service.message("A recovered observation", "queue", "audit-observation");
    await expect(page.getByRole("alert")).toContainText(
      "Temporarily unavailable",
    );
    await expect(page.getByText("Connected", { exact: true })).toBeVisible({
      timeout: 8000,
    });
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    await expect(
      page.getByText("A recovered observation", { exact: true }),
    ).toBeVisible();
    expect(snapshotRequests).toBeGreaterThanOrEqual(3);
  } finally {
    await page.close();
    await f.close();
  }
});

test("refreshes a burst of research changes from one latest-sequence notification", async ({
  page,
}) => {
  const f = await fixture();
  let snapshotRequests = 0;
  try {
    await page.route(isLiveSnapshotRequest, (route) => {
      snapshotRequests++;
      return route.continue();
    });
    await page.goto(f.url);
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    for (let i = 0; i < 40; i++)
      f.service.message("Batch observation " + i, "queue", "batch-" + i);
    await expect(
      page.getByText("Batch observation 0", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Batch observation 39", { exact: true }),
    ).toBeVisible();
    expect(snapshotRequests).toBe(2);
  } finally {
    await page.close();
    await f.close();
  }
});

test("Researcher failure clears and disables message input until recovery", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(f.url);
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    const input = page.getByLabel("Message Researcher", { exact: true });
    const send = page.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    const mode = page.getByRole("combobox", { name: "Message delivery" });
    await input.fill("Clear this draft if input becomes unavailable");
    f.store.mutate(f.research.research_id, "researcher_failed", (m) => {
      f.service.lifecycle.researcherFailed(m, {
        source: "researcher",
        operation: "run",
        occurred_at: new Date().toISOString(),
        message: "HTTP 429: quota exhausted",
      });
    });
    await expect(input).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect(mode).toBeDisabled();
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute(
      "placeholder",
      "Researcher failed · message input unavailable",
    );
    await expect(page.locator(".composer-hint")).toContainText(
      "Fix the cause, then Resume.",
    );
    await expect(page.locator(".agent-context-drawer")).toContainText(
      "HTTP 429: quota exhausted",
    );
    // Message input is unavailable, but recovery controls remain usable.
    await expect(page.locator(".run-controls button")).toBeEnabled();
    f.store.mutate(f.research.research_id, "researcher_recovered", (m) => {
      m.research.researcher_status = "idle";
      m.research.status = "running";
      m.research.pause_reason = null;
      m.research.last_error = null;
    });
    await expect(input).toBeEnabled();
    await expect(send).toBeDisabled();
    await expect(mode).toBeEnabled();
    await expect(input).toHaveValue("");
    await input.fill("Continue after recovery");
    await expect(send).toBeEnabled();
    await expect(page.locator(".composer-hint")).not.toContainText(
      "Researcher failed",
    );
  } finally {
    await page.close();
    await f.close();
  }
});

test("an open dashboard becomes read-only when the research stops", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(f.url);
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    const input = page.getByLabel("Message Researcher", { exact: true });
    await expect(input).toBeEnabled();
    await input.fill("An unsent observation");
    f.stop();
    await expect(input).toBeDisabled();
    await expect(input).toHaveValue("");
    await expect(
      page.getByRole("button", { name: "Compact context" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText("Saved research · read only", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
    await f.close();
  }
});

test("page and Agent URLs survive refresh and browser history; notifications appear once in the conversation", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(
      f.url
        .replace("/?", "/agents?")
        .replace("#token=", "&agent=researcher#token="),
    );
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await expect(page).toHaveURL(/\/agents\?.*agent=researcher$/);
    f.service.message("A delivered notification", "queue", "notice");
    await expect(page.locator(".pending-message")).toContainText(
      "A delivered notification",
    );
    f.deliverPending();
    await expect(page.locator(".pending-message")).toHaveCount(0);
    await expect(
      page.getByText("A delivered notification", { exact: true }),
    ).toHaveCount(1);
    await expect(page.locator(".session-entry.notification")).toContainText(
      "A delivered notification",
    );
    await page.reload();
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await page
      .getByRole("button", { name: "Close Agent conversation" })
      .click();
    await page.getByRole("link", { name: "Results", exact: false }).click();
    await expect(page).toHaveURL(/\/results\?/);
    await page.getByRole("link", { name: "Settings", exact: false }).click();
    await expect(page).toHaveURL(/\/settings\?/);
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: "Metric progress" }),
    ).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel("Agent delegation canvas")).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await page.goForward();
    await expect(page.getByLabel("Message Researcher")).toHaveCount(0);
  } finally {
    await page.close();
    await f.close();
  }
});

test("manual pause clears Researcher input and API errors remain visible during recovery", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(f.url);
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    const input = page.getByLabel("Message Researcher", { exact: true });
    await input.fill("Unsent instruction");
    f.service.pause("manual-pause-ui");
    await expect(input).toBeDisabled();
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute(
      "placeholder",
      "Research paused · message input unavailable",
    );
    f.service.resume("manual-resume-ui");
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await input.fill("Another unsent instruction");
    f.store.mutate(f.research.research_id, "researcher_api_error", (m) => {
      m.research.status = "paused";
      m.research.pause_reason = "researcher_error";
      m.research.researcher_status = "api_error";
      m.research.last_error = {
        source: "researcher",
        operation: "model_request",
        occurred_at: new Date().toISOString(),
        message: "Provider unavailable after retries",
      };
    });
    await expect(input).toBeDisabled();
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute(
      "placeholder",
      "Researcher API error · message input unavailable",
    );
    await expect(page.locator(".agent-context-drawer")).toContainText(
      "Provider unavailable after retries",
    );
    await expect(
      page.getByRole("button", { name: "Resume", exact: true }),
    ).toBeEnabled();
    await page.screenshot({
      path: "/tmp/evoresearch-api-error-researcher.png",
    });
  } finally {
    await page.close();
    await f.close();
  }
});

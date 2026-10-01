import { expect, type Page } from "@playwright/test";

/** Exercise playback against deliberately blocked and failed snapshot requests. */
export async function checkHistoryPlayback(page: Page) {
  const bar = page.getByRole("group", { name: "Recorded history" });
  const timeline = bar.getByRole("slider", { name: "History event sequence" });
  const play = bar.getByRole("button", { name: "Play recorded history" });
  const pause = bar.getByRole("button", { name: "Pause replay" });
  const endpoint = Number(await timeline.getAttribute("max"));
  const loaded = (seq: number) =>
    expect(bar).toContainText(`Historical state · sequence ${seq} ·`);
  const speed = async (value: number) => {
    await bar.getByRole("button", { name: "Playback speed" }).click();
    await bar
      .getByRole("slider", { name: "Events per second" })
      .fill(String(value));
    await page.keyboard.press("Escape");
  };
  const pattern = "**/api/snapshot?as_of=*";

  for (const action of ["finish", "seek"] as const) {
    await timeline.fill("1");
    await loaded(1);
    await speed(1);
    const requests: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(pattern, async (route) => {
      requests.push(
        Number(new URL(route.request().url()).searchParams.get("as_of")),
      );
      if (requests.length === 1) await gate;
      await route.fulfill({ response: await route.fetch() });
    });
    try {
      await play.click();
      await expect.poll(() => requests.length).toBe(1);
      const first = requests[0]!;
      if (action === "finish") {
        // Speed changes apply immediately, even while the first request waits.
        await speed(100);
        await expect(timeline).toHaveValue(String(endpoint));
        await loaded(1); // Keep the previous picture while loading.
        await expect(pause).toBeVisible(); // Reaching the cursor is not completion.
      } else {
        await pause.click();
        await timeline.fill(String(endpoint - 1));
        await expect(play).toBeVisible();
      }
      expect(requests).toEqual([first]); // No parallel requests or queue of frames.
      release();
      const target = action === "finish" ? endpoint : endpoint - 1;
      await loaded(target);
      await expect(pause).toHaveCount(0);
      expect(requests).toEqual([first, target]); // Intermediate events were skipped.
    } finally {
      release();
      await page.unroute(pattern);
    }
  }

  await timeline.fill("1");
  await loaded(1);
  await speed(50);
  await page.route(pattern, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "History unavailable for playback test" }),
    }),
  );
  try {
    await play.click();
    await expect(
      page.getByText("History unavailable for playback test", { exact: true }),
    ).toBeVisible();
    await expect(pause).toHaveCount(0);
    // Retry from a different cursor after a failure must still work.
  } finally {
    await page.unroute(pattern);
  }
  await timeline.fill("1");
  await loaded(1);
  await expect(
    page.getByText("History unavailable for playback test", { exact: true }),
  ).toHaveCount(0);
  await play.click();
  await loaded(endpoint);
  await expect(pause).toHaveCount(0);
}

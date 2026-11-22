import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { workerFixture } from "../support/research.js";
import { connectionFixture } from "./connection-fixture.js";

async function measuredResearch(count: number) {
  const fixture = await connectionFixture(Date.now() - count * 1000 - 60_000);
  const { research, store } = fixture;
  try {
    store.mutate(
      research.research_id,
      "configure_measurements",
      ({ research: current }) => {
        Object.assign(
          current,
          researchFixtureDocuments({
            repo: research.directory,
            title: "Chart interactions",
            base_branch: "evo-baseline-aaaaaaa",
            primary: [
              { key: "loss", direction: "min", description: "Validation loss" },
              { key: "cost", direction: "min", description: "Compute cost" },
            ],
            limits: research.limits,
          }),
        );
        current.baseline.result.primary.cost = 100;
      },
    );
    const first = store.getResearch(research.research_id).state_version;
    for (let i = 1; i <= count; i++) {
      const worker = workerFixture(research, `worker-${i}`);
      store.mutate(research.research_id, "worker_completed", (mutation) =>
        store.saveWorker(mutation, {
          ...worker,
          status: "completed",
          description: `Candidate ${i}`,
          created_at: research.created_at + i * 1000 - 200,
          finished_at: research.created_at + i * 1000,
          result: {
            primary: {
              loss: 100 - (i / count) * 60,
              cost: 100 - (i / count) * 50,
            },
            auxiliary: {},
            selected_runs: [1],
          },
        }),
      );
    }
    return { ...fixture, first };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function openResults(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("link", { name: "Results" }).click();
  return {
    card: page.locator(".progress-chart").first(),
    plot: page.getByRole("img", {
      name: "loss measured results and historical best",
    }),
    scatter: page.locator(".frontier-plot"),
    slider: page.getByRole("slider", { name: "History event sequence" }),
  };
}

async function dragPlot(
  page: Page,
  plot: Locator,
  start: [number, number],
  end: [number, number],
  gesture: "box" | "pan" = "box",
) {
  await plot.scrollIntoViewIfNeeded();
  const box = await plot.locator(".result-plot-surface").boundingBox();
  if (!box) throw new Error("Plot bounds are unavailable");
  const position = ([x, y]: [number, number]) =>
    [box.x + x * box.width, box.y + y * box.height] as const;
  await page.mouse.move(...position(start));
  if (gesture === "box") await page.keyboard.down("Shift");
  try {
    await page.mouse.down();
    await page.mouse.move(...position(end), { steps: 6 });
    await page.mouse.up();
  } finally {
    if (gesture === "box") await page.keyboard.up("Shift");
  }
}

const ticks = (plot: Locator) =>
  plot.locator(".axis-label title").allTextContents();

async function csvDownload(page: Page, button: Locator) {
  const download = page.waitForEvent("download");
  await button.click();
  return readFile(await (await download).path(), "utf8");
}

test("zooms and selects independently, preserving Worker preview and CSV scope in replay", async ({
  page,
}) => {
  const fixture = await measuredResearch(20);
  try {
    const { card, plot, scatter, slider } = await openResults(
      page,
      fixture.url,
    );
    const all = await csvDownload(
      page,
      page.getByRole("button", { name: "Export CSV", exact: true }),
    );
    expect(all.split("\n")[0]).toBe(
      "source,worker_id,commit,elapsed_seconds,primary:loss,primary:cost",
    );
    expect(all.split("\n")).toHaveLength(22);
    expect(all).toContain("worker,worker-20,,20,40,50");

    const point = plot.locator('[data-candidate-id="worker-9"]');
    await point.hover();
    const preview = page.getByRole("region", { name: "Result summary" });
    await expect(preview).toContainText("Candidate 9");
    await preview.getByRole("button", { name: "Close result summary" }).click();

    const other = await ticks(scatter);
    await expect(
      card.getByRole("button", { name: "Box zoom" }),
    ).toHaveAttribute("aria-pressed", "true");
    await card.getByRole("button", { name: "Select points" }).click();
    const another = plot.locator('[data-candidate-id="worker-11"]');
    await point.click();
    await expect(point).toHaveAttribute("aria-pressed", "true");
    await another.click({ modifiers: ["Shift"] });
    await expect(card.getByRole("status")).toHaveText("2 selected");
    await expect(another).toHaveAttribute("aria-pressed", "true");
    await point.click({ modifiers: ["Shift"] });
    await expect(card.getByRole("status")).toHaveText("1 selected");
    await expect(point).toHaveAttribute("aria-pressed", "false");
    await point.press("Shift+Enter");
    await expect(card.getByRole("status")).toHaveText("2 selected");
    await point.click();
    await expect(card.getByRole("status")).toHaveText("1 selected");
    await expect(point).toHaveAttribute("aria-pressed", "true");
    await expect(another).toHaveAttribute("aria-pressed", "false");

    // Returning a Shift drag to its starting point must not become a click.
    const rect = (await another.boundingBox())!;
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.keyboard.down("Shift");
    try {
      await page.mouse.down();
      await page.mouse.move(x + 25, y);
      await page.mouse.move(x, y);
      await page.mouse.up();
    } finally {
      await page.keyboard.up("Shift");
    }
    await expect(card.getByRole("status")).toHaveText("1 selected");
    await expect(another).toHaveAttribute("aria-pressed", "false");

    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75]);
    const selected = await plot
      .locator(".result-point-selected")
      .evaluateAll((dots) =>
        dots.map((dot) => (dot as SVGElement).dataset.candidateId),
      );
    expect(selected).toEqual([
      "worker-7",
      "worker-8",
      "worker-9",
      "worker-10",
      "worker-11",
    ]);
    const selectionCsv = await csvDownload(
      page,
      card.getByRole("button", { name: "Export selected CSV" }),
    );
    expect(
      selectionCsv
        .split("\n")
        .slice(1)
        .map((row) => row.split(",")[1]),
    ).toEqual(selected);

    await card.getByRole("button", { name: "Box zoom" }).click();
    await dragPlot(page, plot, [0.285, 0.2], [0.715, 0.8]);
    const zoomed = await ticks(plot);
    await expect(plot.locator(".data-point")).toHaveCount(9);
    expect(await ticks(scatter)).toEqual(other);
    await dragPlot(page, plot, [0.55, 0.2], [0.66, 0.2], "pan");
    const panned = await ticks(plot);
    expect(panned).not.toEqual(zoomed);

    await slider.fill(String(fixture.first));
    await expect(plot.locator(".data-point")).toHaveCount(0);
    expect(await ticks(plot)).toEqual(panned);
    await expect(card.getByRole("status")).toHaveText("0 selected");
    await expect(
      card.getByRole("button", { name: "Export selected CSV" }),
    ).toBeDisabled();
    const historical = await csvDownload(
      page,
      page.getByRole("button", { name: "Export CSV", exact: true }),
    );
    expect(historical.split("\n")).toHaveLength(2);
    expect(historical.split("\n")[1]).toContain("baseline,");

    await page.getByRole("button", { name: "Return to current state" }).click();
    await expect(card.getByRole("status")).toHaveText("5 selected");
    expect(await ticks(plot)).toEqual(panned);
    await card.getByRole("button", { name: "Clear selection" }).click();
    await expect(plot.locator(".result-point-selected")).toHaveCount(0);
    await card.getByRole("button", { name: "Reset zoom" }).click();
    await expect(plot.locator(".data-point")).toHaveCount(21);
    await point.focus();
    await expect(preview).toContainText("Candidate 9");
    await page.keyboard.press("Escape");
    const plotBox = (await plot.locator(".result-plot-surface").boundingBox())!;
    await page.mouse.move(plotBox.x + plotBox.width / 2, plotBox.y + 15);
    await page.mouse.wheel(0, -300);
    await expect(
      card.getByRole("button", { name: "Reset zoom" }),
    ).toBeEnabled();

    await page.getByRole("checkbox", { name: "cost" }).uncheck();
    const scatterCard = page.locator(".chart-card").filter({ has: scatter });
    await scatterCard.getByRole("button", { name: "Select points" }).click();
    await dragPlot(page, scatter, [0.25, 0.5], [0.55, 0.5]);
    await expect(scatter.locator(".result-point-selected")).toHaveCount(7);
    await expect(
      scatterCard.getByRole("button", { name: "Select points" }),
    ).toHaveAttribute("aria-pressed", "true");

    await page.keyboard.press("Escape");
    const frontier = page.locator(".frontier-list");
    const winner = frontier.getByRole("button", {
      name: "Open details for Candidate 20 (worker-20)",
    });
    await expect(winner).toContainText("Candidate 20");
    await expect(winner).toContainText("loss");
    await expect(winner).toHaveAccessibleDescription(/loss\s*40/);
    await winner.hover();
    await winner.focus();
    await expect(preview).toHaveCount(0);
    await winner.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Candidate 20", exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("keeps zoom through database-backed dashboard replay with 10,000 Workers", async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const fixture = await measuredResearch(10_000);
  try {
    const { card, plot, slider } = await openResults(page, fixture.url);
    await expect(plot.locator(".data-point")).toHaveCount(10_001);
    const mark = plot.locator(".data-point").nth(1);
    await expect(mark).toHaveCSS("stroke", "none");
    expect(Number(await mark.getAttribute("r"))).toBeLessThan(4);
    let started = performance.now();
    await card.getByRole("button", { name: "Select points" }).click();
    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75]);
    await expect(
      card.getByRole("button", { name: "Export selected CSV" }),
    ).toBeEnabled();
    const selectMs = performance.now() - started;
    await card.getByRole("button", { name: "Clear selection" }).click();
    started = performance.now();
    await card.getByRole("button", { name: "Box zoom" }).click();
    await dragPlot(page, plot, [0.76, 0.1], [0.999, 0.96]);
    await expect(
      card.getByRole("button", { name: "Reset zoom" }),
    ).toBeEnabled();
    const zoomMs = performance.now() - started;
    const beforePan = await ticks(plot);
    started = performance.now();
    await dragPlot(page, plot, [0.5, 0.1], [0.48, 0.1], "pan");
    const viewport = await ticks(plot);
    const panMs = performance.now() - started;
    expect(viewport).not.toEqual(beforePan);
    const bar = page.getByRole("group", { name: "Recorded history" });
    const samples: number[] = [];
    const snapshots: number[] = [];
    for (const count of [9500, 8500, 9900, 8000, 9700]) {
      const event = fixture.first + count;
      const start = performance.now();
      const snapshot = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/snapshot" &&
          url.searchParams.get("as_of") === String(event)
        );
      });
      await slider.fill(String(event));
      await (await snapshot).finished();
      snapshots.push(performance.now() - start);
      await expect(bar).toContainText(`Historical state · sequence ${event} ·`);
      samples.push(performance.now() - start);
      expect(await ticks(plot)).toEqual(viewport);
      await expect(
        plot.locator(`[data-candidate-id="worker-${count}"]`),
      ).toHaveCount(1);
      await expect(
        plot.locator(`[data-candidate-id="worker-${count + 1}"]`),
      ).toHaveCount(0);
    }
    const track = (await slider.boundingBox())!;
    await page.mouse.move(
      track.x + track.width * 0.97,
      track.y + track.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      track.x + track.width * 0.78,
      track.y + track.height / 2,
      { steps: 10 },
    );
    const released = performance.now();
    await page.mouse.up();
    const end = Number(await slider.inputValue());
    expect(end).toBeLessThan(fixture.first + 8_500);
    await expect(bar).toContainText(`Historical state · sequence ${end} ·`);
    const settleMs = performance.now() - released;
    expect(await ticks(plot)).toEqual(viewport);
    await info.attach("chart timings (ms)", {
      body: JSON.stringify({
        selectMs,
        zoomMs,
        panMs,
        replayMs: samples,
        snapshotMs: snapshots,
        settleMs,
      }),
      contentType: "application/json",
    });
  } finally {
    await page.close();
    await fixture.close();
  }
});

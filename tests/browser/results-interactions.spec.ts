import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { parallelPalette } from "../../web/src/features/results/parallel-colors.js";
import { workerFixture } from "../support/research.js";
import { connectionFixture } from "./connection-fixture.js";

async function measuredResearch(
  count: number,
  {
    coincident = false,
    parallel = false,
    auxiliary = false,
    scale = (value: number) => value,
  }: {
    coincident?: boolean;
    parallel?: boolean;
    auxiliary?: boolean;
    scale?: (value: number) => number;
  } = {},
) {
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
              ...(parallel
                ? [
                    {
                      key: "memory",
                      direction: "min" as const,
                      description: "Memory",
                    },
                  ]
                : []),
            ],
            auxiliary: auxiliary
              ? [{ key: "quality", description: "Auxiliary quality" }]
              : [],
            limits: research.limits,
          }),
        );
        current.baseline.result.primary.cost = scale(parallel ? 50 : 100);
        current.baseline.result.primary.loss = scale(
          parallel ? 100 : current.baseline.result.primary.loss!,
        );
        if (parallel) {
          current.baseline.result.primary.memory = scale(20);
        }
      },
    );
    const first = store.getResearch(research.research_id).state_version;
    for (let i = 1; i <= count; i++) {
      const worker = workerFixture(research, `worker-${i}`);
      const progress = coincident ? 1 : i / count;
      store.mutate(research.research_id, "worker_completed", (mutation) =>
        store.saveWorker(mutation, {
          ...worker,
          status: "completed",
          description: `Candidate ${i}`,
          created_at: research.created_at + i * 1000 - 200,
          finished_at: research.created_at + i * 1000,
          result: {
            primary: {
              loss: scale(100 - progress * 60),
              cost: scale(parallel ? 50 + progress * 50 : 100 - progress * 50),
              ...(parallel ? { memory: scale(20 + progress * 20) } : {}),
            },
            auxiliary: auxiliary ? { quality: i * 10 } : {},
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
  modifier: "Shift" | "Space" | null = "Shift",
  beforeRelease?: () => Promise<void>,
) {
  await plot.scrollIntoViewIfNeeded();
  const box = await plot.locator(".result-plot-surface").boundingBox();
  if (!box) throw new Error("Plot bounds are unavailable");
  const position = ([x, y]: [number, number]) =>
    [box.x + x * box.width, box.y + y * box.height] as const;
  await page.mouse.move(...position(start));
  if (modifier) await page.keyboard.down(modifier);
  await page.mouse.down();
  try {
    await page.mouse.move(...position(end), { steps: 6 });
    await beforeRelease?.();
  } finally {
    await page.mouse.up();
    if (modifier) await page.keyboard.up(modifier);
  }
}

const ticks = (plot: Locator) =>
  plot.locator(".axis-label title").allTextContents();

test("keeps long numeric tick labels inside Results charts", async ({
  page,
}) => {
  const fixture = await measuredResearch(4, {
    parallel: true,
    scale: (value) => -value * 0.0000631552,
  });
  try {
    await page.setViewportSize({ width: 390, height: 960 });
    const { plot, scatter } = await openResults(page, fixture.url);
    const coordinates = page.getByRole("img", {
      name: "Pareto frontier parallel coordinates",
    });
    await page.evaluate(() => document.fonts.ready);
    const fits = async (chart: Locator) => {
      await expect(chart).toBeVisible();
      await expect
        .poll(() =>
          chart.locator("text.axis-label").evaluateAll((labels) => {
            return (
              labels.length > 0 &&
              labels.every((label) => {
                const frame = (
                  label as SVGTextElement
                ).ownerSVGElement!.getBoundingClientRect();
                const text = label.getBoundingClientRect();
                return (
                  text.left >= frame.left - 0.5 &&
                  text.right <= frame.right + 0.5
                );
              })
            );
          }),
        )
        .toBe(true);
    };
    await fits(plot);
    await fits(coordinates);
    expect(
      await plot.locator("text.axis-label").evaluateAll((labels) =>
        labels.some((label) => {
          const raw = label.querySelector("title")?.textContent;
          const visible = label.firstChild?.textContent;
          return !!raw && !!visible && raw.length > 8 && visible.length <= 8;
        }),
      ),
    ).toBe(true);
    await page.getByRole("checkbox", { name: "memory", exact: true }).uncheck();
    await fits(scatter);
    await page.setViewportSize({ width: 1440, height: 960 });
    await fits(scatter);
    await fits(plot);
  } finally {
    await page.close();
    await fixture.close();
  }
});

async function csvDownload(page: Page, button: Locator) {
  const download = page.waitForEvent("download");
  await button.click();
  return readFile(await (await download).path(), "utf8");
}

test("parallel coordinates fit the card on the first frame and after resizing", async ({
  page,
}) => {
  const fixture = await measuredResearch(4, { parallel: true });
  try {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.goto(fixture.url);
    const firstFrame = await page
      .getByRole("link", { name: "Results" })
      .evaluate(
        (link) =>
          new Promise<{ chart: number; card: number }>((resolve) => {
            function readFrame() {
              const plot = document.querySelector(".parallel-plot");
              if (!plot) {
                requestAnimationFrame(readFrame);
                return;
              }
              resolve({
                chart: plot.clientWidth,
                card: plot.parentElement!.clientWidth,
              });
            }
            requestAnimationFrame(readFrame);
            (link as HTMLAnchorElement).click();
          }),
      );
    expect(firstFrame.chart).toBe(firstFrame.card);

    await page.setViewportSize({ width: 1280, height: 1000 });
    const plot = page.getByRole("img", {
      name: "Pareto frontier parallel coordinates",
    });
    await expect
      .poll(() =>
        plot.evaluate(
          (svg) => svg.clientWidth - svg.parentElement!.clientWidth,
        ),
      )
      .toBe(0);
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("parallel coordinates share zoom, line selection and replay behavior", async ({
  page,
}) => {
  const fixture = await measuredResearch(4, { parallel: true });
  try {
    const { slider } = await openResults(page, fixture.url);
    const chart = page.locator(".results-analysis-card");
    const plot = chart.getByRole("img", {
      name: "Pareto frontier parallel coordinates",
    });
    const candidate = (id: number) =>
      plot.getByRole("button", { name: `worker-${id}`, exact: true });
    const circles = (id: number) => candidate(id).locator("circle");
    const reset = chart.getByRole("button", { name: "Reset zoom" });
    await expect(plot.locator(".metric-axis")).toHaveCount(3);
    await expect(reset).toBeDisabled();
    const initial = await ticks(plot);
    await expect(candidate(4)).toHaveCSS("opacity", "0.5");
    await expect(candidate(4).locator(".series-line")).toHaveCSS(
      "opacity",
      "1",
    );
    await circles(2).first().hover();
    await expect(candidate(2)).toHaveCSS("opacity", "0.72");
    await expect(
      page.getByRole("region", { name: "Result summary" }),
    ).toContainText("Candidate 2");
    await chart.getByRole("button", { name: "Select points" }).click();
    await expect(candidate(4)).toHaveCSS("opacity", "0.5");
    await circles(2).first().click();
    await circles(3)
      .first()
      .click({ modifiers: ["Shift"] });
    await expect(chart.getByRole("status")).toHaveText("2 selected");
    await expect(candidate(2)).toHaveCSS("opacity", "0.88");
    await expect(candidate(4)).toHaveCSS("opacity", "0.5");
    await circles(2)
      .first()
      .click({ modifiers: ["Shift"] });
    await expect(chart.getByRole("status")).toHaveText("1 selected");

    const surfaceBeforeZoom = (await plot
      .locator(".result-plot-surface")
      .boundingBox())!;
    // Between the first two axes, Worker 4 crosses this spot with no marker.
    await page.mouse.click(
      surfaceBeforeZoom.x + surfaceBeforeZoom.width * 0.1,
      surfaceBeforeZoom.y + surfaceBeforeZoom.height * 0.2,
    );
    await expect(
      plot.getByRole("button", { name: "worker-4" }),
    ).toHaveAttribute("aria-pressed", "true");
    await chart.getByRole("button", { name: "Clear selection" }).click();

    await dragPlot(page, plot, [0.075, 0.15], [0.12, 0.26], null);
    await expect(
      plot.getByRole("button", { name: "worker-4" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(chart.getByRole("status")).toHaveText("1 selected");
    const csv = await csvDownload(
      page,
      chart.getByRole("button", { name: "Export selected CSV" }),
    );
    expect(csv.split("\n")).toHaveLength(2);
    expect(csv).toContain("worker,worker-4,,4,40,100,40");

    await chart.getByRole("button", { name: "Select points" }).click();
    await dragPlot(page, plot, [0.5, 0.3], [0.54, 0.4], "Space");
    await expect.poll(() => ticks(plot)).not.toEqual(initial);
    await expect(chart.getByRole("status")).toHaveText("1 selected");
    await reset.click();
    await expect.poll(() => ticks(plot)).toEqual(initial);

    const navigate = chart.getByRole("button", { name: "Navigate" });
    const panSurface = (await plot
      .locator(".result-plot-surface")
      .boundingBox())!;
    await page.mouse.move(panSurface.x + 12, panSurface.y + 12);
    await navigate.press("Space");
    await expect(navigate).toHaveAttribute("aria-pressed", "true");
    await dragPlot(page, plot, [0.05, 0.1], [0.85, 0.85]);
    await expect(reset).toBeEnabled();
    const boxed = await ticks(plot);
    expect(boxed).not.toEqual(initial);
    const surface = await plot.locator(".result-plot-surface").boundingBox();
    await page.mouse.move(
      surface!.x + surface!.width / 2,
      surface!.y + surface!.height / 2,
    );
    await page.mouse.wheel(0, -150);
    await expect.poll(() => ticks(plot)).not.toEqual(boxed);
    const wheeled = await ticks(plot);
    await dragPlot(page, plot, [0.5, 0.3], [0.54, 0.4], null);
    await expect.poll(() => ticks(plot)).not.toEqual(wheeled);
    const panned = await ticks(plot);

    await slider.fill(String(fixture.first));
    await expect(chart.getByRole("status")).toHaveText("0 selected");
    expect(await ticks(plot)).toEqual(panned);
    await expect(plot.getByRole("button", { name: /worker-/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Return to current state" }).click();
    await expect(chart.getByRole("status")).toHaveText("1 selected");
    expect(await ticks(plot)).toEqual(panned);
    await reset.click();
    await expect(reset).toBeDisabled();
    expect(await ticks(plot)).toEqual(initial);
    await page.keyboard.press("Escape");
    await expect(chart.getByRole("status")).toHaveText("0 selected");
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("parallel coordinates reuse a shuffled palette consistently during replay", async ({
  page,
}) => {
  const count = parallelPalette.light.length;
  const fixture = await measuredResearch(count * 2, { parallel: true });
  try {
    await page.emulateMedia({ colorScheme: "light" });
    const { slider } = await openResults(page, fixture.url);
    const chart = page.getByRole("img", {
      name: "Pareto frontier parallel coordinates",
    });
    const lines = chart.locator(".series-line");
    const strokes = () =>
      lines.evaluateAll((elements) =>
        elements.map((element) => getComputedStyle(element).stroke),
      );
    // The baseline is drawn last in a color the cycle never uses.
    const cycles = (colors: string[]) => {
      const first = colors.slice(0, count);
      const second = colors.slice(count, count * 2);
      expect(new Set(first).size).toBe(count);
      expect([...second].sort()).toEqual([...first].sort());
      expect(second).not.toEqual(first);
      expect(second[0]).not.toBe(first.at(-1));
      expect(first).not.toContain(colors.at(-1));
    };
    await expect(lines).toHaveCount(count * 2 + 1);
    await expect(chart.locator(".parallel-baseline")).toHaveCount(1);
    const light = await strokes();
    cycles(light);

    await slider.fill(String(fixture.first + count));
    await expect(lines).toHaveCount(count + 1);
    expect(await strokes()).toEqual([...light.slice(0, count), light.at(-1)]);
    await page.getByRole("button", { name: "Return to current state" }).click();
    await expect(lines).toHaveCount(count * 2 + 1);
    expect(await strokes()).toEqual(light);

    const toggle = page.getByRole("checkbox", { name: "Baseline" });
    await toggle.uncheck();
    await expect(lines).toHaveCount(count * 2);
    await expect(chart.locator(".parallel-baseline")).toHaveCount(0);
    expect(await strokes()).toEqual(light.slice(0, count * 2));
    await toggle.check();
    await expect(lines).toHaveCount(count * 2 + 1);

    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(strokes).not.toEqual(light);
    cycles(await strokes());
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("selected and baseline scatter and progress marks use distinct fills in both themes", async ({
  page,
}) => {
  const fixture = await measuredResearch(8);
  try {
    await page.emulateMedia({ colorScheme: "light" });
    const { card, plot, scatter } = await openResults(page, fixture.url);
    const scatterCard = page.locator(".results-analysis-card");
    const marks = [
      { toolbar: card, plot },
      { toolbar: scatterCard, plot: scatter },
    ];
    const chosen = '[data-candidate-id="worker-4"]';
    const other = '[data-candidate-id="worker-5"]';
    const fill = (mark: Locator) =>
      mark.evaluate((element) => getComputedStyle(element).fill);
    for (const { toolbar, plot } of marks) {
      await toolbar.getByRole("button", { name: "Select points" }).click();
      await plot.locator(chosen).click();
      await expect(plot.locator(chosen)).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(plot.locator(chosen)).not.toHaveCSS("stroke", "none");
      await expect(plot.locator(chosen)).not.toHaveCSS(
        "fill",
        await fill(plot.locator(other)),
      );
      const baseline = await fill(
        plot.locator('[data-candidate-id="baseline"]'),
      );
      expect(baseline).not.toBe(await fill(plot.locator(other)));
      expect(baseline).not.toBe(await fill(plot.locator(chosen)));
    }
    const lightFill = await fill(plot.locator(chosen));

    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    for (const { plot } of marks) {
      await expect(plot.locator(chosen)).not.toHaveCSS("fill", lightFill);
      await expect(plot.locator(chosen)).not.toHaveCSS(
        "fill",
        await fill(plot.locator(other)),
      );
      await expect(plot.locator(chosen)).not.toHaveCSS("stroke", "none");
    }
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("opens chart shortcuts and keeps selection controls usable at narrow widths", async ({
  browser,
}) => {
  const fixture = await measuredResearch(8, { parallel: true });
  const page = await browser.newPage({
    viewport: { width: 390, height: 960 },
    hasTouch: true,
    ignoreHTTPSErrors: true,
  });
  try {
    const { card, plot } = await openResults(page, fixture.url);
    const shortcuts = page.getByRole("button", { name: "Shortcuts" });
    const guide = page.getByRole("region", { name: "Chart shortcuts" });
    await expect(guide).toBeHidden();
    await shortcuts.tap();
    await expect(guide).toBeVisible();
    await expect(guide.getByText("Add what’s in the box")).toBeVisible();
    await expect(guide.locator("dt > kbd")).toHaveText([
      "Scroll",
      "Esc",
      "Drag",
      "Shift + Drag",
      "Click",
      "Shift + Click",
      "Drag",
      "Shift + Drag",
      "Space + Drag",
    ]);
    const guideBounds = (await guide.boundingBox())!;
    expect(guideBounds.x).toBeGreaterThanOrEqual(0);
    expect(guideBounds.x + guideBounds.width).toBeLessThanOrEqual(390);
    await page.keyboard.press("Escape");
    await expect(guide).toBeHidden();
    const selectionActions = card.getByRole("group", {
      name: "Selection actions",
    });
    const clear = selectionActions.getByRole("button", {
      name: "Clear selection",
    });
    const exportSelected = selectionActions.getByRole("button", {
      name: "Export selected CSV",
    });
    await expect(selectionActions.getByRole("status")).toHaveText("0 selected");
    await expect(clear).toBeDisabled();
    await expect(exportSelected).toBeDisabled();
    const toolbarBounds = (await selectionActions.boundingBox())!;
    const plotBounds = (await plot.boundingBox())!;
    const clearBounds = (await clear.boundingBox())!;
    const exportBounds = (await exportSelected.boundingBox())!;
    expect(toolbarBounds.y + toolbarBounds.height).toBeLessThanOrEqual(
      plotBounds.y,
    );
    expect(clearBounds.y).toBe(exportBounds.y);
    expect(clearBounds.x + clearBounds.width).toBeLessThan(exportBounds.x);
    await card.getByRole("button", { name: "Select points" }).tap();
    await expect(selectionActions.getByRole("status")).toHaveText("0 selected");
    expect((await selectionActions.boundingBox())!.height).toBe(
      toolbarBounds.height,
    );
    await plot.locator('[data-candidate-id="worker-4"]').tap();
    await expect(card.getByRole("status")).toHaveText("1 selected");
    await expect(clear).toBeEnabled();
    await expect(exportSelected).toBeEnabled();
    await expect(
      page.getByRole("region", { name: "Result summary" }),
    ).toContainText("Candidate 4");
    const analysis = page.locator(".results-analysis-card");
    await analysis.getByRole("button", { name: "Select points" }).tap();
    const line = analysis.getByRole("button", {
      name: "worker-5",
      exact: true,
    });
    await line.locator("circle").first().tap();
    await expect(analysis.getByRole("status")).toHaveText("1 selected");
    await expect(
      page.getByRole("region", { name: "Result summary" }),
    ).toContainText("Candidate 5");
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("Escape cancels a box first and clears only the current chart", async ({
  page,
}) => {
  const fixture = await measuredResearch(20);
  try {
    const { card, plot, scatter } = await openResults(page, fixture.url);
    const otherCard = page.locator(".results-analysis-card");
    const otherTool = otherCard.getByRole("button", { name: "Select points" });
    await otherTool.click();
    await scatter.locator('[data-candidate-id="worker-20"]').click();
    const otherSelection = otherCard.getByRole("status");
    await expect(otherSelection).toHaveText("1 selected");

    await card.getByRole("button", { name: "Select points" }).click();
    const point = plot.locator('[data-candidate-id="worker-17"]');
    await point.click();
    const selection = card.getByRole("status");
    await expect(selection).toHaveText("1 selected");

    await page.getByRole("button", { name: "Shortcuts" }).click();
    const guide = page.getByRole("region", { name: "Chart shortcuts" });
    await expect(guide).toBeVisible();
    await plot
      .locator(".result-plot-surface")
      .hover({ position: { x: 12, y: 12 } });
    await page.keyboard.press("Escape");
    await expect(guide).toBeHidden();
    await expect(selection).toHaveText("1 selected");

    const box = plot.locator(".result-plot-box");
    const cancelDrag = async () => {
      await expect(box).toHaveAttribute("visibility", "visible");
      await page.keyboard.down("Escape");
      try {
        await expect(box).toHaveAttribute("visibility", "hidden");
        await page.keyboard.down("Escape");
      } finally {
        await page.keyboard.up("Escape");
      }
    };
    await otherTool.focus();
    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75], null, cancelDrag);
    await expect(point).toHaveAttribute("aria-pressed", "true");
    await expect(selection).toHaveText("1 selected");
    await expect(otherSelection).toHaveText("1 selected");

    await card.getByRole("button", { name: "Navigate" }).click();
    await otherTool.focus();
    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75], "Shift", cancelDrag);
    await expect(
      card.getByRole("button", { name: "Reset zoom" }),
    ).toBeDisabled();
    await expect(selection).toHaveText("1 selected");
    await expect(otherTool).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(selection).toHaveText("0 selected");
    await expect(otherSelection).toHaveText("1 selected");
    await page.mouse.move(5, 5);
    await page.keyboard.press("Escape");
    await expect(otherSelection).toHaveText("0 selected");
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("reset clears a wheel gesture before its idle timer fires", async ({
  page,
}) => {
  const fixture = await measuredResearch(8);
  try {
    const { card, plot } = await openResults(page, fixture.url);
    const reset = card.getByRole("button", { name: "Reset zoom" });
    await expect(reset).toBeDisabled();
    const initial = await ticks(plot);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const wheel = async () => {
      await plot.locator(".result-plot-surface").evaluate((surface) => {
        const rect = surface.getBoundingClientRect();
        surface.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: -300,
            clientX: rect.x + rect.width / 2,
            clientY: rect.y + rect.height / 2,
          }),
        );
      });
      await page.clock.runFor(32);
      await expect(reset).toBeEnabled();
    };
    await wheel();
    const magnified = await ticks(plot);
    expect(magnified).not.toEqual(initial);
    await reset.evaluate((button: HTMLButtonElement) => button.click());
    await page.clock.runFor(200);
    await expect(reset).toBeDisabled();
    expect(await ticks(plot)).toEqual(initial);

    await wheel();
    await reset.evaluate((button: HTMLButtonElement) => button.click());
    await expect(reset).toBeDisabled();
    await wheel();
    expect(await ticks(plot)).toEqual(magnified);
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("replay that removes a chart surface cancels its drag and restores mouse selection", async ({
  page,
}) => {
  const fixture = await measuredResearch(5, { auxiliary: true });
  try {
    const { slider } = await openResults(page, fixture.url);
    await page.getByRole("checkbox", { name: "quality", exact: true }).check();
    const plot = page.getByRole("img", { name: "quality measured results" });
    const card = page.locator(".progress-chart").filter({ has: plot });
    await card.getByRole("button", { name: "Select points" }).click();
    await dragPlot(page, plot, [0.2, 0.2], [0.8, 0.8], null, async () => {
      await expect(plot.locator(".result-plot-box")).toHaveAttribute(
        "visibility",
        "visible",
      );
      await slider.fill(String(fixture.first));
      await expect(plot).toHaveCount(0);
    });
    await page.getByRole("button", { name: "Return to current state" }).click();
    await plot.locator('[data-candidate-id="worker-3"]').click();
    await expect(card.getByRole("status")).toHaveText("1 selected");
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("zooms and selects independently, preserving Worker preview and CSV scope in replay", async ({
  page,
}) => {
  const fixture = await measuredResearch(20);
  try {
    const { card, plot, scatter, slider } = await openResults(
      page,
      fixture.url,
    );
    const help = page.getByRole("region", { name: "Chart shortcuts" });
    await page.getByRole("button", { name: "Shortcuts" }).click();
    await expect(help.getByText("Navigate", { exact: true })).toBeVisible();
    await expect(
      help.getByText("Select points", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Shortcuts" }).click();
    await expect(help).toBeHidden();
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
      card.getByRole("button", { name: "Navigate" }),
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
    await another.press("Shift+Space");
    await expect(card.getByRole("status")).toHaveText("2 selected");
    await another.press("Shift+Space");
    await expect(card.getByRole("status")).toHaveText("1 selected");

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

    const far = plot.locator('[data-candidate-id="worker-17"]');
    await far.click({ modifiers: ["Shift"] });
    for (let i = 0; i < 2; i++) {
      await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75]);
      await expect(card.getByRole("status")).toHaveText("6 selected");
      await expect(point).toHaveAttribute("aria-pressed", "true");
      await expect(far).toHaveAttribute("aria-pressed", "true");
    }
    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75], null);
    await expect(card.getByRole("status")).toHaveText("5 selected");
    await expect(far).toHaveAttribute("aria-pressed", "false");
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

    const unpanned = await ticks(plot);
    await far.focus();
    await dragPlot(page, plot, [0.55, 0.2], [0.6, 0.2], "Space");
    await expect.poll(() => ticks(plot)).not.toEqual(unpanned);
    await expect(card.getByRole("status")).toHaveText("5 selected");
    await expect(far).toHaveAttribute("aria-pressed", "false");
    await card.getByRole("button", { name: "Reset zoom" }).click();
    await expect.poll(() => ticks(plot)).toEqual(unpanned);

    await card.getByRole("button", { name: "Navigate" }).click();
    await expect(card.getByRole("status")).toHaveText("5 selected");
    await expect(
      card.getByRole("button", { name: "Export selected CSV" }),
    ).toBeEnabled();
    await dragPlot(page, plot, [0.285, 0.2], [0.715, 0.8]);
    const zoomed = await ticks(plot);
    await expect(plot.locator(".data-point")).toHaveCount(9);
    expect(await ticks(scatter)).toEqual(other);
    await dragPlot(page, plot, [0.55, 0.2], [0.66, 0.2], null);
    const panned = await ticks(plot);
    expect(panned).not.toEqual(zoomed);

    await slider.fill(String(fixture.first));
    await expect(plot.locator(".data-point")).toHaveCount(0);
    expect(await ticks(plot)).toEqual(panned);
    await expect(card.getByRole("status")).toHaveText("0 selected");
    await expect(
      card.getByRole("button", { name: "Clear selection" }),
    ).toBeEnabled();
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
    await expect(scatter.locator(".result-point-selected")).toHaveCount(0);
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

test("browses coincident results and opens a Worker from their shared mark", async ({
  page,
}) => {
  const fixture = await measuredResearch(3, { coincident: true });
  try {
    const { scatter, slider } = await openResults(page, fixture.url);
    const mark = scatter.locator('[data-candidate-id="worker-3"]');
    const preview = page.getByRole("region", { name: "Result summary" });
    const position = preview.getByRole("status");
    await expect(scatter.locator(".data-point")).toHaveCount(2);
    await expect(scatter.locator(".frontier-curve")).toHaveCount(0);
    await mark.press("Enter");
    const next = preview.getByRole("button", { name: "Next result" });
    await expect(next).toBeFocused();
    await expect(position).toHaveText("1 of 3 results");
    await page.keyboard.press("ArrowRight");
    await expect(position).toHaveText("2 of 3 results");
    await expect(preview).toContainText("Candidate 2");
    await preview.getByRole("button", { name: "Previous result" }).click();
    await expect(preview).toContainText("Candidate 3");

    await slider.fill(String(fixture.first + 2));
    await expect(preview).toHaveCount(0);
    await scatter.locator('[data-candidate-id="worker-2"]').hover();
    await expect(position).toHaveText("1 of 2 results");
    await next.click();
    await expect(preview).toContainText("Candidate 1");
    await preview.getByRole("button", { name: "Open Worker details" }).click();
    await expect(
      page.getByRole("heading", { name: "Candidate 1", exact: true }),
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
    const mark = plot.locator('[data-candidate-id="worker-10000"]');
    await expect(mark).toBeAttached();
    const displayed = await plot.locator(".data-point").count();
    expect(displayed).toBeLessThan(10_001);
    await expect(mark).toHaveCSS("stroke", "none");
    expect(Number(await mark.getAttribute("r"))).toBeLessThan(4);
    await mark.hover();
    await expect(
      page.getByRole("region", { name: "Result summary" }),
    ).toContainText("Candidate 10000");
    let started = performance.now();
    await card.getByRole("button", { name: "Select points" }).click();
    await dragPlot(page, plot, [0.32, 0.28], [0.58, 0.75]);
    await expect(
      card.getByRole("button", { name: "Export selected CSV" }),
    ).toBeEnabled();
    const selectMs = performance.now() - started;
    const selectedCsv = await csvDownload(
      page,
      card.getByRole("button", { name: "Export selected CSV" }),
    );
    expect(selectedCsv.split("\n").length).toBeGreaterThan(
      (await plot.locator(".result-point-selected").count()) + 1,
    );
    await card.getByRole("button", { name: "Clear selection" }).click();
    started = performance.now();
    await card.getByRole("button", { name: "Navigate" }).click();
    await dragPlot(page, plot, [0.76, 0.1], [0.999, 0.96]);
    await expect(
      card.getByRole("button", { name: "Reset zoom" }),
    ).toBeEnabled();
    const zoomMs = performance.now() - started;
    const beforePan = await ticks(plot);
    started = performance.now();
    await dragPlot(page, plot, [0.5, 0.1], [0.48, 0.1], null);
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

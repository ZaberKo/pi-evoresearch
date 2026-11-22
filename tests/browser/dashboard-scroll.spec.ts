import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import type { Worker } from "../../src/protocol/index.js";
import { connectionFixture } from "./connection-fixture.js";

async function scrollToBottom(page: Page) {
  await page.locator(".page").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
}

async function expectHistoryAtBottom(page: Page) {
  await expect
    .poll(() =>
      page
        .getByRole("group", { name: "Recorded history" })
        .evaluate((bar) =>
          Math.abs(bar.getBoundingClientRect().bottom - innerHeight),
        ),
    )
    .toBeLessThanOrEqual(1);
}

for (const viewport of [
  { width: 1920, height: 960 },
  { width: 1280, height: 800 },
  { width: 1250, height: 800 },
  { width: 1440, height: 799 },
  { width: 960, height: 640 },
  { width: 390, height: 844 },
]) {
  test(`keeps history below page content when scrolling at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    const fixture = await connectionFixture();
    try {
      fixture.store.mutate(
        fixture.research.research_id,
        "long_content",
        (m) => {
          m.research.research_instructions.content +=
            "\n\n## Detailed research instructions\n\n" +
            "Preserve measurement conditions and inspect the experiment evidence.\n\n".repeat(
              100,
            );
        },
      );
      for (let i = 0; i < 20; i++) {
        const workerId = `scrollworker${i}`;
        fixture.store.mutate(
          fixture.research.research_id,
          "worker_running",
          (m) => {
            fixture.store.saveWorker(m, {
              worker_id: workerId,
              research_id: fixture.research.research_id,
              parent_worker_id: null,
              parent_commit: fixture.research.baseline.commit,
              status: "running",
              description: `Inspect proposal ${i} and its measurement conditions`,
              assignment: {
                file_path: join(fixture.root, workerId, "assignment.md"),
                content: "Inspect the experiment evidence.",
              },
              worktree_path: join(fixture.root, workerId),
              branch: `evo-${workerId}`,
              experiment_path: join(fixture.root, workerId, `evo-${workerId}`),
              created_at: Date.now(),
              finished_at: null,
              final_commit: null,
              report: null,
              result: null,
              session: null,
              researcher_session_snapshot: null,
              last_error: null,
            } satisfies Worker);
          },
        );
      }
      await page.setViewportSize(viewport);
      await page.goto(fixture.url);
      await expect(page.getByText("Connected", { exact: true })).toBeAttached();
      await expectHistoryAtBottom(page);
      await page.locator(".research-instructions > summary").click();
      const instructions = page.locator(".research-instructions > article");
      await instructions.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      expect(
        await instructions.evaluate((element) => element.scrollTop),
      ).toBeGreaterThan(0);
      const desktop = viewport.width > 1250 && viewport.height >= 800;
      if (desktop) {
        await instructions.hover();
        await page.mouse.wheel(0, 2000);
        await expect
          .poll(() =>
            page.locator(".page").evaluate((element) => element.scrollTop),
          )
          .toBeGreaterThan(0);
      }
      await scrollToBottom(page);
      await expectHistoryAtBottom(page);
      if (desktop) {
        await expect
          .poll(() =>
            page.evaluate(
              () => document.documentElement.scrollHeight - innerHeight,
            ),
          )
          .toBeLessThanOrEqual(1);
        const canvas = page.getByLabel("Agent delegation canvas");
        const history = page.getByRole("group", { name: "Recorded history" });
        const frame = (await canvas.boundingBox())!;
        const bar = (await history.boundingBox())!;
        expect(frame.y + frame.height).toBeLessThanOrEqual(bar.y + 1);
        await page.screenshot({
          path: testInfo.outputPath("agents-instructions-scrolled.png"),
        });
      }
      // Collapsing after scrolling must restore the layout without leaving a gap.
      await page.locator(".research-instructions > summary").click();
      await scrollToBottom(page);
      await expectHistoryAtBottom(page);
      for (const name of ["Population", "Results", "Activity", "Settings"]) {
        await page.getByRole("link", { name, exact: false }).click();
        await page
          .locator(".workspace-content details")
          .evaluateAll((details) => {
            for (const detail of details)
              (detail as HTMLDetailsElement).open = true;
          });
        await scrollToBottom(page);
        await expectHistoryAtBottom(page);
        await expect
          .poll(() =>
            page.evaluate(
              () => document.documentElement.scrollWidth - innerWidth,
            ),
          )
          .toBeLessThanOrEqual(1);
        await page.evaluate(() => window.scrollTo(0, window.scrollY / 2));
        await expectHistoryAtBottom(page);
      }
    } finally {
      await page.close();
      await fixture.close();
    }
  });
}

test("graph canvases and history track fill the main column on a wide desktop", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    await page.setViewportSize({ width: 2880, height: 1440 });
    await page.goto(fixture.url);
    for (const [name, label] of [
      ["Agents", "Agent delegation canvas"],
      ["Population", "Population inheritance canvas"],
    ] as const) {
      await page.getByRole("link", { name, exact: true }).click();
      const canvas = page.getByLabel(label);
      await expect(canvas).toBeVisible();
      const frame = (await canvas.boundingBox())!;
      const main = (await page.locator("main").boundingBox())!;
      expect(frame.x - main.x).toBeLessThan(40);
      expect(main.x + main.width - frame.x - frame.width).toBeLessThan(40);
      const track = await page.locator(".history-bar-inner").evaluate((bar) => {
        const rect = bar.getBoundingClientRect();
        const style = getComputedStyle(bar);
        return [
          rect.left + parseFloat(style.paddingLeft),
          rect.right - parseFloat(style.paddingRight),
        ];
      });
      expect(Math.abs(frame.x - track[0]!)).toBeLessThanOrEqual(1);
      expect(Math.abs(frame.x + frame.width - track[1]!)).toBeLessThanOrEqual(
        1,
      );
    }
    await page.getByRole("link", { name: "Results", exact: true }).click();
    await expect(page.locator("main")).toHaveAttribute("data-page", "results");
    expect((await page.locator(".page").boundingBox())!.width).toBe(
      (await page.locator("main").boundingBox())!.width,
    );
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("Population resizes its canvas with the viewport and keeps the legend above history", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.goto(fixture.url);
    await page.getByRole("link", { name: "Population", exact: true }).click();
    const canvas = page.getByLabel("Population inheritance canvas");
    const legend = page.locator(".tree-legend");
    const history = page.locator(".history-bar");
    await expect(canvas).toBeVisible();
    const height = (await canvas.boundingBox())!.height;
    for (const viewport of [
      { width: 1440, height: 1440 },
      { width: 960, height: 640 },
    ]) {
      await page.setViewportSize(viewport);
      const frame = (await canvas.boundingBox())!;
      const key = (await legend.boundingBox())!;
      const bar = (await history.boundingBox())!;
      expect(
        (await canvas.locator(".react-flow").boundingBox())!.height,
      ).toBeCloseTo(frame.height);
      expect(frame.y + frame.height).toBeCloseTo(key.y);
      expect(key.y + key.height).toBeLessThan(bar.y);
      expect(bar.y + bar.height).toBeCloseTo(viewport.height);
      if (viewport.height > 800) {
        expect(frame.height - height).toBeCloseTo(viewport.height - 800);
        expect(frame.height).toBeGreaterThan(760);
      }
      await canvas.locator('.react-flow__node[data-id="baseline"]').click();
      await expect(
        page.getByRole("heading", { name: "Baseline", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Close details" }).click();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(canvas).toBeHidden();
    await expect(
      page.getByRole("list", { name: "Workers and baseline" }),
    ).toBeVisible();
  } finally {
    await page.close();
    await fixture.close();
  }
});

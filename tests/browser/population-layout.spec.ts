import { expect, test } from "@playwright/test";
import { join } from "node:path";
import type { Worker } from "../../src/protocol/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { connectionFixture } from "./connection-fixture.js";
import { workerFixture } from "../support/research.js";

test("fits a deep Population in overview and restores cards when zoomed in", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    const { store, research } = fixture;
    store.batch((mutate) => {
      for (let i = 0; i < 520; i++) {
        const worker = workerFixture(research, `branch-${i}`);
        worker.parent_worker_id = i >= 4 ? `branch-${i - 4}` : null;
        worker.created_at = research.created_at + i;
        mutate(research.research_id, "worker_changed", (m) =>
          store.saveWorker(m, worker),
        );
      }
    });
    await page.goto(fixture.url);
    await page.getByRole("link", { name: "Population" }).click();
    const canvas = page.getByLabel("Population inheritance canvas");
    const fit = canvas.locator(".react-flow__controls-fitview");
    await expect(canvas.locator(".candidate.compact")).toHaveCount(521);
    await expect(canvas.locator(".react-flow__edge")).toHaveCount(520);
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.wheel(0, -1400);
    await expect(
      canvas.locator(".candidate.fixed-size strong").first(),
    ).toBeVisible();
    await expect(canvas.locator(".candidate.compact")).toHaveCount(0);
    await fit.click();
    await expect(canvas.locator(".candidate.compact")).toHaveCount(521);
  } finally {
    await page.close();
    await fixture.close();
  }
});

for (const objectiveCount of [1, 3, 5, 6]) {
  test(`Population lays out cards with ${objectiveCount} primary objectives`, async ({
    page,
  }, testInfo) => {
    const fixture = await connectionFixture();
    try {
      const keys = [
        "loss",
        "second_very_long_metric_name",
        "accuracy",
        "latency_ms",
        "memory_mb",
        "sixth_objective",
      ].slice(0, objectiveCount);
      const primary = Object.fromEntries(
        keys.map((key, index) => [key, index + 1]),
      );
      fixture.store.mutate(
        fixture.research.research_id,
        "primary_objectives",
        (mutation) => {
          Object.assign(
            mutation.research,
            researchFixtureDocuments({
              repo: fixture.root,
              primary: keys.map((key) => ({ key, direction: "min" as const })),
            }),
          );
          mutation.research.baseline.result.primary = primary;
        },
      );
      const longDescription =
        "A deliberately long research description that fills both permitted title lines of the Worker card";
      const workers: Worker[] = Array.from({ length: 3 }, (_, number) => ({
        worker_id: "layoutworker" + number,
        research_id: fixture.research.research_id,
        parent_worker_id: null,
        parent_commit: fixture.research.baseline.commit,
        status: number ? "completed" : "running",
        description: longDescription,
        assignment: {
          file_path: join(fixture.root, "assignment.md"),
          content: "Assignment",
        },
        worktree_path: fixture.root,
        branch: "worker" + number,
        experiment_path: fixture.root,
        created_at: Date.now() + number,
        finished_at: number ? Date.now() : null,
        final_commit: number ? "a".repeat(40) : null,
        report: null,
        result: number
          ? {
              primary,
              auxiliary: {},
              selected_runs: [1],
            }
          : null,
        session: null,
        researcher_session_snapshot: null,
        last_error: null,
      }));
      for (const worker of workers)
        fixture.store.mutate(
          fixture.research.research_id,
          "worker",
          (mutation) => fixture.store.saveWorker(mutation, worker),
        );
      await page.goto(fixture.url);
      await page.getByRole("link", { name: "Population" }).click();
      const canvas = page.getByLabel("Population inheritance canvas");
      const cards = canvas.locator(".candidate.completed, .candidate.running");
      const separated = () =>
        cards.evaluateAll((elements) => {
          const rectangles = elements
            .map((element) => element.getBoundingClientRect())
            .sort((a, b) => a.y - b.y);
          return rectangles.every(
            (rectangle, index) =>
              !index || rectangle.top > rectangles[index - 1]!.bottom + 8,
          );
        });
      await expect(cards).toHaveCount(3);
      const baselineMetrics = canvas.locator(
        ".candidate.baseline .candidate-metric",
      );
      await expect(baselineMetrics).toHaveCount(Math.min(objectiveCount, 5));
      await expect.poll(separated).toBe(true);
      const unmeasuredHeight = await cards
        .first()
        .evaluate((card) => card.clientHeight);
      const first = workers[0]!;
      fixture.store.mutate(
        fixture.research.research_id,
        "worker_completed",
        (mutation) =>
          fixture.store.saveWorker(mutation, {
            ...first,
            status: "completed",
            finished_at: Date.now(),
            final_commit: "a".repeat(40),
            result: {
              primary,
              auxiliary: {},
              selected_runs: [1],
            },
          }),
      );
      await expect(canvas.locator(".candidate.completed")).toHaveCount(3);
      for (const card of await canvas.locator(".candidate").all()) {
        const metrics = card.locator(".candidate-metric");
        await expect(metrics).toHaveCount(Math.min(objectiveCount, 5));
        await expect(metrics.locator("span")).toHaveText(keys.slice(0, 5));
        expect(
          await metrics.evaluateAll((elements) =>
            elements.every(
              (element, index) =>
                !index ||
                element.getBoundingClientRect().top >
                  elements[index - 1]!.getBoundingClientRect().bottom,
            ),
          ),
        ).toBe(true);
      }
      if (objectiveCount > 1) {
        expect(
          await cards.first().evaluate((card) => card.clientHeight),
        ).toBeGreaterThan(unmeasuredHeight);
      }
      await expect.poll(separated).toBe(true);
      await page
        .getByRole("button", { name: "Hide 3 descendant Workers of baseline" })
        .click();
      await expect(cards).toHaveCount(0);
      await page
        .getByRole("button", { name: "Show 3 descendant Workers of baseline" })
        .click();
      await expect(cards).toHaveCount(3);
      await expect.poll(separated).toBe(true);
      await page
        .getByRole("searchbox", { name: "Search workers" })
        .fill("layoutworker2");
      await expect(cards).toHaveCount(1);
      await page.getByRole("searchbox", { name: "Search workers" }).fill("");
      await expect(cards).toHaveCount(3);
      await expect.poll(separated).toBe(true);
      for (const theme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: 1440, height: 1000 });
        await expect.poll(separated).toBe(true);
        await expect(cards.last()).toBeInViewport({ ratio: 0.999 });
        await page.screenshot({
          path: testInfo.outputPath(`population-measured-${theme}.png`),
          animations: "disabled",
        });
      }
    } finally {
      await page.close();
      await fixture.close();
    }
  });
}

import { expect, test } from "@playwright/test";
import { join } from "node:path";
import type { Worker } from "../../src/protocol/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { connectionFixture } from "./connection-fixture.js";

test("Population spaces measured cards after growth, filtering and collapsing", async ({
  page,
}, testInfo) => {
  const fixture = await connectionFixture();
  try {
    fixture.store.mutate(
      fixture.research.research_id,
      "two_objectives",
      (mutation) => {
        Object.assign(
          mutation.research,
          researchFixtureDocuments({
            repo: fixture.root,
            primary: [
              { key: "loss", direction: "min" },
              { key: "second_very_long_metric_name", direction: "min" },
            ],
          }),
        );
        mutation.research.baseline.result.primary = {
          loss: 1,
          second_very_long_metric_name: 5,
        };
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
            primary: { loss: 0.5, second_very_long_metric_name: 1 },
            auxiliary: {},
            selected_runs: [1],
          }
        : null,
      session: null,
      researcher_session_snapshot: null,
      last_error: null,
    }));
    for (const worker of workers)
      fixture.store.mutate(fixture.research.research_id, "worker", (mutation) =>
        fixture.store.saveWorker(mutation, worker),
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
    await expect.poll(separated).toBe(true);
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
            primary: { loss: 0.5, second_very_long_metric_name: 1 },
            auxiliary: {},
            selected_runs: [1],
          },
        }),
    );
    await expect(canvas.locator(".candidate.completed")).toHaveCount(3);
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

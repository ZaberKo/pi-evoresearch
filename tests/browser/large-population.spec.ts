import { expect, test } from "@playwright/test";
import { runPaths } from "../../src/worker-paths.js";
import { workerFixture } from "../support/research.js";
import { connectionFixture } from "./connection-fixture.js";

test("limits saved Agent branches and paginates execution and review history independently", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    const { store, research } = fixture;
    for (let index = 0; index < 103; index++) {
      const workerId = `saved-${index}`;
      const createdAt = research.created_at + index;
      store.mutate(research.research_id, "saved_worker", (mutation) => {
        const worker = workerFixture(research, workerId);
        store.saveWorker(mutation, {
          ...worker,
          status: "failed",
          created_at: createdAt,
          finished_at: createdAt,
        });
        store.saveEvaluation(mutation, {
          research_id: research.research_id,
          worker_id: workerId,
          evaluation_id: `execution-${index}`,
          run_number: 1,
          status: "failed",
          created_at: createdAt,
          finished_at: createdAt,
          command: "measure",
          ...runPaths(worker.experiment_path, 1),
          code_commit: worker.parent_commit,
          output_commit: null,
          archive_error: null,
          pid: null,
          process_start_identity: null,
          exit_code: 1,
          metrics: null,
          error: null,
        });
        store.saveReview(mutation, {
          research_id: research.research_id,
          worker_id: workerId,
          review_id: `review-${index}`,
          reviewer_id: `reviewer-${index}`,
          status: "completed",
          decision: "approved",
          reviewed_commit: worker.parent_commit,
          created_at: createdAt,
          finished_at: createdAt,
          feedback: "Approved",
          last_error: null,
          session: null,
        });
      });
    }
    store.mutate(research.research_id, "current_worker", (mutation) =>
      store.saveWorker(mutation, {
        ...workerFixture(research, "current"),
        status: "running",
      }),
    );
    await page.goto(fixture.url);
    const canvas = page.getByLabel("Agent delegation canvas");
    await page.getByRole("checkbox", { name: "Show finished Workers" }).check();
    await expect(canvas.locator(".agent-worker")).toHaveCount(101);
    await expect(canvas.getByText("3 older Workers hidden")).toBeVisible();
    await expect(canvas.locator('[data-id="saved-0"]')).toHaveCount(0);
    await expect(canvas.locator('[data-id="saved-102"]')).toHaveCount(1);
    await expect(canvas.locator('[data-id="current"]')).toHaveCount(1);
    const recent = canvas.locator('[data-id="saved-102"] .agent-worker');
    await expect(recent).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () => (await recent.boundingBox())?.width)
      .toBeGreaterThan(100);
    await canvas.locator(".react-flow__controls-fitview").click();
    await expect
      .poll(async () => (await recent.boundingBox())?.width)
      .toBeLessThan(53);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".agents-cutoff-mobile")).toHaveText(
      "3 older Workers hidden",
    );
    await expect(page.locator(".agents-cutoff-mobile")).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.getByRole("link", { name: "Population" }).click();
    const population = page.getByLabel("Population inheritance canvas");
    const first = population.locator('[data-id="baseline"]');
    const last = population.locator('[data-id="current"]');
    await expect(first).toBeInViewport();
    await expect(last).toBeInViewport();
    const zoom = () =>
      population
        .locator(".react-flow__viewport")
        .evaluate(
          (node) => new DOMMatrixReadOnly(getComputedStyle(node).transform).a,
        );
    // React Flow refits after replacing estimated card heights with measurements.
    // Both end nodes can already be visible during the first, provisional fit.
    let fitted = Number.NaN;
    await expect
      .poll(async () => {
        const previous = fitted;
        fitted = await zoom();
        return fitted === previous;
      })
      .toBe(true);
    expect(fitted).toBeLessThan(0.2);
    await population.locator(".react-flow__controls-zoomout").click();
    await expect.poll(zoom).toBeLessThan(fitted);
    await population.locator(".react-flow__controls-fitview").click();
    await expect.poll(zoom).toBeCloseTo(fitted, 3);
    await expect(last).toBeInViewport();

    await page.getByRole("link", { name: "Activity" }).click();
    const executions = page.locator(".card").filter({
      has: page.getByRole("heading", { name: "Experiment runs" }),
    });
    const reviews = page.locator(".card").filter({
      has: page.getByRole("heading", { name: "Reviews", exact: true }),
    });
    await expect(executions.locator("details")).toHaveCount(15);
    await expect(reviews.locator("details")).toHaveCount(15);
    await executions
      .getByRole("button", { name: "Next experiment runs page" })
      .click();
    await expect(executions.getByRole("navigation")).toContainText(
      "16–30 of 103",
    );
    await expect(reviews.getByRole("navigation")).toContainText("1–15 of 103");
    for (let pageNumber = 3; pageNumber <= 7; pageNumber++)
      await executions
        .getByRole("button", { name: "Next experiment runs page" })
        .click();
    await expect(executions.locator("details")).toHaveCount(13);
    await expect(executions.getByRole("navigation")).toContainText(
      "91–103 of 103",
    );
    await expect(reviews.locator("details").first()).toContainText("saved-102");
    await expect(
      executions.getByRole("button", {
        name: "Next experiment runs page",
      }),
    ).toBeDisabled();
    await reviews.getByRole("button", { name: "Next reviews page" }).click();
    await expect(reviews.getByRole("navigation")).toContainText("16–30 of 103");
    await page
      .getByRole("slider", { name: "History event sequence" })
      .press("Home");
    await expect(executions.getByText("No experiment runs yet")).toBeVisible();
    await expect(reviews.getByText("No reviews yet")).toBeVisible();
  } finally {
    await page.close();
    await fixture.close();
  }
});

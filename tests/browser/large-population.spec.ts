import { expect, test } from "@playwright/test";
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
          output_directory: worker.experiment_path,
          code_commit: worker.parent_commit,
          output_commit: null,
          archive_error: null,
          pid: null,
          process_start_identity: null,
          exit_code: 1,
          metrics: null,
          log_path: `${worker.experiment_path}/execution.log`,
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
    await page.getByRole("checkbox", { name: "Show saved Agents" }).check();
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

    await page.getByRole("link", { name: "Activity" }).click();
    const executions = page.locator(".card").filter({
      has: page.getByRole("heading", { name: "Experiment executions" }),
    });
    const reviews = page.locator(".card").filter({
      has: page.getByRole("heading", { name: "Implementation reviews" }),
    });
    await expect(executions.locator("details")).toHaveCount(50);
    await expect(reviews.locator("details")).toHaveCount(50);
    await executions
      .getByRole("button", { name: "Next experiment executions page" })
      .click();
    await expect(executions.getByRole("navigation")).toContainText(
      "51–100 of 103",
    );
    await expect(reviews.getByRole("navigation")).toContainText("1–50 of 103");
    await executions
      .getByRole("button", { name: "Next experiment executions page" })
      .click();
    await expect(executions.locator("details")).toHaveCount(3);
    await expect(executions.getByRole("navigation")).toContainText(
      "101–103 of 103",
    );
    await expect(reviews.locator("details").first()).toContainText("saved-102");
    await expect(
      executions.getByRole("button", {
        name: "Next experiment executions page",
      }),
    ).toBeDisabled();
    await reviews
      .getByRole("button", { name: "Next implementation reviews page" })
      .click();
    await expect(reviews.getByRole("navigation")).toContainText(
      "51–100 of 103",
    );
    await page
      .getByRole("slider", { name: "History event sequence" })
      .press("Home");
    await expect(executions.getByText("No experiments started.")).toBeVisible();
    await expect(
      reviews.getByText("No implementation reviews recorded."),
    ).toBeVisible();
  } finally {
    await page.close();
    await fixture.close();
  }
});

import { expect, test } from "@playwright/test";
import { join } from "node:path";
import type { Worker } from "../../src/protocol/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { connectionFixture } from "./connection-fixture.js";
import { workerFixture } from "../support/research.js";

test("packs filtered branches without moving them to different generations", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    const { research, store } = fixture;
    const branches = [
      { id: "old-parent", parent: null, loss: 200 },
      { id: "kept-parent", parent: null, loss: 150 },
      { id: "old-child", parent: "old-parent", loss: 175 },
      { id: "active-child", parent: "kept-parent", loss: null },
      { id: "frontier-child", parent: "kept-parent", loss: 10 },
    ];
    store.batch((mutate) => {
      branches.forEach(({ id, parent, loss }, index) => {
        const createdAt = research.created_at + index;
        mutate(research.research_id, "worker_changed", (mutation) =>
          store.saveWorker(mutation, {
            ...workerFixture(research, id),
            parent_worker_id: parent,
            created_at: createdAt,
            ...(id === "frontier-child" && {
              description: "Calibrate projection range",
            }),
            ...(id === "old-child" && {
              report: {
                file_path: join(research.directory, id, "report.md"),
                content: "Verified cache savings",
              },
            }),
            ...(loss !== null && {
              status: "completed",
              finished_at: createdAt + 1,
              final_commit: research.baseline.commit,
              result: {
                primary: { loss },
                auxiliary: {},
                selected_runs: [1],
              },
            }),
          }),
        );
      });
    });
    await page.goto(fixture.url);
    await page.getByRole("link", { name: "Population" }).click();
    const canvas = page.getByLabel("Population inheritance canvas");
    const cards = canvas.locator(".react-flow__node-candidate");
    const node = (id: string) => cards.and(canvas.locator(`[data-id="${id}"]`));
    const position = (id: string) =>
      node(id).evaluate((element) => {
        const { e, f } = new DOMMatrixReadOnly(
          getComputedStyle(element).transform,
        );
        return { x: e, y: f };
      });
    const filter = page.getByRole("combobox", { name: "Filter population" });
    await expect(cards).toHaveCount(6);
    const baseline = await position("baseline");
    const parent = await position("kept-parent");
    const active = await position("active-child");
    const frontier = await position("frontier-child");
    expect(parent.x - baseline.x).toBe(frontier.x - parent.x);
    expect(parent.x).toBeGreaterThan(baseline.x);
    expect(parent.y).toBeGreaterThan(0);
    expect(frontier.y).toBeGreaterThan(active.y);

    for (const [value, match, original] of [
      ["active", "active-child", active],
      ["frontier", "frontier-child", frontier],
    ] as const) {
      await filter.selectOption(value);
      await expect(cards).toHaveCount(3);
      await expect
        .poll(() => position("kept-parent"))
        .toEqual({ x: parent.x, y: 0 });
      await expect.poll(() => position(match)).toEqual({ x: original.x, y: 0 });
      await expect(canvas.locator(".react-flow__edge")).toHaveCount(2);
    }

    await filter.selectOption("all");
    await expect(cards).toHaveCount(6);
    await expect.poll(() => position("frontier-child")).toEqual(frontier);
    const search = page.getByRole("searchbox", { name: "Search workers" });
    await search.fill("CALIBRATE");
    await expect(cards).toHaveCount(6);
    const freshRead = () =>
      page.waitForRequest((request) => {
        const url = new URL(request.url());
        return (
          url.pathname === "/api/snapshot" && !url.searchParams.has("if_seq")
        );
      });
    await Promise.all([freshRead(), search.press("Enter")]);
    await expect(cards).toHaveCount(3);
    await expect
      .poll(() => position("frontier-child"))
      .toEqual({ x: frontier.x, y: 0 });
    await Promise.all([freshRead(), search.press("Enter")]);
    await expect(
      page.getByRole("button", { name: "Search", exact: true }),
    ).toBeEnabled();

    await search.fill("CACHE SAVINGS");
    await search.press("Enter");
    await expect(cards).toHaveCount(1);
    await expect(node("baseline")).toBeVisible();
  } finally {
    await page.close();
    await fixture.close();
  }
});

test("filters completed Workers by metrics in live and recorded Population views", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  try {
    const { research, store } = fixture;
    store.mutate(
      research.research_id,
      "configure_metrics",
      ({ research: current }) => {
        Object.assign(
          current,
          researchFixtureDocuments({
            repo: research.directory,
            auxiliary: [
              { key: "latency_ms", direction: "min" },
              { key: "notes" },
            ],
          }),
        );
        current.baseline.result.auxiliary.latency_ms = 50;
      },
    );
    const workers = [
      {
        id: "slow-parent",
        parent: null,
        status: "completed",
        loss: 0.4,
        latency: 50,
      },
      {
        id: "unfinished",
        parent: "slow-parent",
        status: "running",
        loss: 0.1,
        latency: 15,
      },
      {
        id: "fast-child",
        parent: "slow-parent",
        status: "completed",
        loss: 0.19,
        latency: 19,
      },
    ] as const;
    let early = 0;
    workers.forEach(({ id, parent, status, loss, latency }, index) => {
      const created = research.created_at + index;
      const { seq } = store.mutate(
        research.research_id,
        "worker_changed",
        (mutation) =>
          store.saveWorker(mutation, {
            ...workerFixture(research, id),
            parent_worker_id: parent,
            created_at: created,
            description: id,
            status,
            ...(status === "completed" && {
              finished_at: created + 1,
              final_commit: research.baseline.commit,
              result: {
                primary: { loss },
                auxiliary: { latency_ms: latency },
                selected_runs: [1],
              },
            }),
          }),
      );
      if (id === "unfinished") early = seq;
    });

    await page.goto(fixture.url);
    await page.getByRole("link", { name: "Population" }).click();
    const text = page.getByRole("searchbox", { name: "Search workers" });
    const canvas = page.getByLabel("Population inheritance canvas");
    const cards = canvas.locator(".react-flow__node-candidate");
    const matches = page.locator(".population-count[role=status]");
    const toggle = page.getByRole("group", { name: "Worker search mode" });
    const metrics = toggle.getByRole("button", { name: "Metrics" });
    const expression = page.getByRole("combobox", {
      name: "Metric expression",
    });

    // Text keeps its existing branch context and restores its query on return.
    await text.fill("UNFINISHED");
    await text.press("Enter");
    await expect(cards).toHaveCount(3);
    await metrics.click();
    await expect(expression).toBeFocused();
    await expect(expression).toHaveAttribute("placeholder", /^e.g. loss <= /);
    await expect(cards).toHaveCount(4);
    await expression.fill("l");
    const suggestions = page.getByRole("listbox", { name: "Numeric metrics" });
    await expect(suggestions.getByRole("option")).toHaveCount(2);
    const hint = await page
      .getByText("insert metric", { exact: false })
      .boundingBox();
    expect((await suggestions.boundingBox())!.y).toBeGreaterThan(
      hint!.y + hint!.height,
    );
    await expression.press("ArrowDown");
    await expect(
      suggestions.getByRole("option", { name: "latency_ms Auxiliary" }),
    ).toHaveAttribute("aria-selected", "true");
    await expression.press("Tab");
    await expect(expression).toHaveValue("latency_ms ");
    await expect(expression).toBeFocused();
    await expect(suggestions).toHaveCount(0);

    const filter = "loss <= 0.2 && (latency_ms < 20 || !(latency_ms > 30))";
    await expression.fill(filter);
    await expect(cards).toHaveCount(4);
    await expression.press("Enter");
    await expect(matches).toHaveText("1 match");
    await expect(cards).toHaveCount(2); // A matching Worker and the baseline reference.
    await expect(canvas.locator('[data-id="fast-child"]')).toBeVisible();
    await expect(canvas.locator('[data-id="slow-parent"]')).toHaveCount(0);
    await expect(canvas.locator(".react-flow__edge")).toHaveCount(0);

    await expression.fill("notes >= 1");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText(
      'Unknown numeric metric "notes".',
    );
    await expect(matches).toHaveText("1 match");
    await expect(page.locator(".population-metric-applied")).toHaveText(
      "Applied " + filter,
    );
    await expression.press("Escape");
    await expect(expression).toHaveValue(filter);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await toggle.getByRole("button", { name: "Text", exact: true }).click();
    await expect(text).toHaveValue("UNFINISHED");
    await expect(canvas.locator('[data-id="slow-parent"]')).toBeVisible();
    await metrics.click();
    await expect(expression).toHaveValue(filter);

    await page
      .getByRole("slider", { name: "History event sequence" })
      .fill(String(early));
    await expect(matches).toHaveText("0 matches");
    await expect(expression).toHaveValue(filter);
    await Promise.all([
      page.waitForRequest((request) => {
        const url = new URL(request.url());
        return (
          url.pathname === "/api/snapshot" &&
          url.searchParams.get("as_of") === String(early)
        );
      }),
      expression.press("Enter"),
    ]);
    await expect(matches).toHaveText("0 matches");
    await page.getByRole("button", { name: "Return to current state" }).click();
    await expect(matches).toHaveText("1 match");

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileList = page.getByRole("list", { name: "Workers and baseline" });
    await expect(mobileList.getByRole("button")).toHaveCount(2);
    await expression.fill("lo");
    await suggestions.getByRole("option", { name: "loss Primary" }).click();
    await expect(expression).toHaveValue("loss ");
    await page.getByRole("button", { name: "Clear metric filter" }).click();
    await expect(expression).toBeEmpty();
    await expect(mobileList.getByRole("button")).toHaveCount(4);
  } finally {
    await page.close();
    await fixture.close();
  }
});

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
    const overview = canvas.locator(".population-overview-card");
    const links = canvas.locator(".population-links .react-flow__edge-path");
    const boundsNode = canvas.locator('[data-id="overview-bounds"]');
    await expect(overview).toHaveCount(521);
    await expect(boundsNode).toHaveCSS("visibility", "hidden");
    expect((await links.getAttribute("d"))?.match(/M/g)).toHaveLength(520);
    await canvas
      .locator('.population-overview-card[data-id="baseline"]')
      .click();
    const closeDetails = page.getByRole("button", { name: "Close details" });
    await expect(closeDetails).toBeVisible();
    await closeDetails.click();
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.wheel(0, -1400);
    await expect(
      canvas.locator(".candidate.fixed-size strong").first(),
    ).toBeVisible();
    await expect(overview).toHaveCount(0);
    await expect(boundsNode).toHaveCSS("visibility", "hidden");
    const miniMapTree = canvas.locator(
      ".react-flow__minimap path.react-flow__minimap-node",
    );
    expect((await miniMapTree.getAttribute("d"))?.match(/M/g)).toHaveLength(
      521,
    );
    const zoom = () =>
      canvas
        .locator(".react-flow__viewport")
        .evaluate(
          (node) => new DOMMatrixReadOnly(getComputedStyle(node).transform).a,
        );
    const before = await zoom();
    const { seq } = store.mutate(
      research.research_id,
      "research_changed",
      (m) => {
        m.research.researcher_refresh_count++;
      },
    );
    await expect(
      page.getByRole("slider", { name: "History event sequence" }),
    ).toHaveAttribute("max", String(seq));
    await expect.poll(zoom).toBeCloseTo(before, 3);
    await fit.click();
    await expect(overview).toHaveCount(521);
    const fitted = await zoom();
    await canvas.getByRole("button", { name: "Zoom In" }).click();
    await expect.poll(zoom).toBeGreaterThan(fitted);
    await canvas.getByRole("button", { name: "Zoom Out" }).click();
    await expect.poll(zoom).toBeCloseTo(fitted, 3);
    await canvas
      .locator('.population-overview-card[data-id="branch-0"]')
      .press("Enter");
    await expect(canvas.locator(".population-selected-links")).toHaveAttribute(
      "d",
      /^M/,
    );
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
        description: `Proposal ${number + 1}. ${longDescription}`,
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
      const search = page.getByRole("searchbox", { name: "Search workers" });
      await search.fill("proposal 3");
      await search.press("Enter");
      await expect(cards).toHaveCount(1);
      await search.fill("");
      await search.press("Enter");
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

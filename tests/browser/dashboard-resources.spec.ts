import { expect, test } from "@playwright/test";
import { connectionFixture } from "./connection-fixture.js";

// Unrelated Agent events can arrive faster than a remote session file is read.
// They must not keep aborting the already requested conversation.
test("loads conversation while newer research events keep arriving", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let updates: ReturnType<typeof setInterval> | undefined;
  try {
    fixture.service.message("Recorded conversation", "queue", "first-message");
    fixture.deliverPending();
    await page.route("**/api/session-log?*", async (route) => {
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.fulfill({ response }).catch(() => undefined);
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 80);
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await expect(
      page
        .locator(".session-entry")
        .getByText("Recorded conversation", { exact: true }),
    ).toBeVisible({ timeout: 4000 });
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

test("a blocked newer conversation cannot overwrite a rewind or a view change", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const earlier = fixture.service.research().state_version;
    fixture.store.mutate(
      fixture.research.research_id,
      "research_changed",
      (m) => {
        m.research.researcher_refresh_count += 1;
      },
    );
    const latest = fixture.service.research().state_version;
    let blocked = false;
    await page.route("**/api/session-log?*", async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const frame = Number(query.get("as_of"));
      const view = query.get("view");
      if (!blocked && frame === latest) {
        blocked = true;
        await gate;
      }
      await route
        .fulfill({
          json: {
            model: null,
            display: null,
            path: null,
            system_prompt: null,
            entries: [
              {
                id: `frame-${frame}-${view}`,
                message: { role: "user", content: `${view} at ${frame}` },
              },
            ],
            total: 1,
            next_before: null,
          },
        })
        .catch(() => undefined);
    });
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await expect.poll(() => blocked).toBe(true);
    await page
      .getByRole("slider", { name: "History event sequence" })
      .fill(String(earlier));
    await expect(
      page.getByText(`context at ${earlier}`, { exact: true }),
    ).toBeVisible();
    release();
    await expect(
      page.getByText(`context at ${latest}`, { exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("button", { name: "Full History", exact: true })
      .click();
    await expect(
      page.getByText(`history at ${earlier}`, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(`context at ${earlier}`, { exact: true }),
    ).toHaveCount(0);
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

test("reports failed Result reads during continuous events and recovers before switching Worker", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let updates: ReturnType<typeof setInterval> | undefined;
  let failing = true;
  try {
    for (const workerId of ["resource-a", "resource-b"]) {
      fixture.store.mutate(
        fixture.research.research_id,
        "worker_completed",
        (m) => {
          fixture.store.saveWorker(m, {
            worker_id: workerId,
            research_id: fixture.research.research_id,
            parent_worker_id: null,
            parent_commit: fixture.research.baseline.commit,
            status: "completed",
            description: workerId,
            assignment: {
              file_path: `${fixture.root}/${workerId}/assignment.md`,
              content: "Measure.",
            },
            worktree_path: fixture.root,
            branch: workerId,
            experiment_path: `${fixture.root}/${workerId}`,
            created_at: Date.now(),
            finished_at: Date.now(),
            final_commit: fixture.research.baseline.commit,
            report: {
              file_path: `${fixture.root}/${workerId}/report.md`,
              content: "Measured.",
            },
            result: {
              primary: { loss: 0.5 },
              auxiliary: {},
              selected_runs: [1],
            },
            session: null,
            researcher_session_snapshot: null,
            last_error: null,
          });
        },
      );
    }
    await page.route("**/api/artifact?*", async (route) => {
      const worker = new URL(route.request().url()).searchParams.get("worker");
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (failing) {
        await route
          .fulfill({ status: 503, json: { error: "Result read unavailable" } })
          .catch(() => undefined);
        return;
      }
      await route
        .fulfill({ json: { text: JSON.stringify({ worker }) } })
        .catch(() => undefined);
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 80);
    await page.goto(
      fixture.url.replace("/?", "/population?worker=resource-a&"),
    );
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Result", exact: true }).click();
    await expect(
      page.getByText("Result read unavailable", { exact: true }),
    ).toBeVisible();
    failing = false;
    await expect(page.locator(".artifact")).toContainText("resource-a", {
      timeout: 4000,
    });
    await expect(
      page.getByText("Result read unavailable", { exact: true }),
    ).toHaveCount(0);
    await page.goto(
      fixture.url.replace("/?", "/population?worker=resource-b&"),
    );
    await page.getByRole("button", { name: "Result", exact: true }).click();
    await expect(page.locator(".artifact")).toContainText("resource-b", {
      timeout: 4000,
    });
    await expect(page.locator(".artifact")).not.toContainText("resource-a");
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

test("conversation read errors remain visible during continuous updates and clear on success", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let updates: ReturnType<typeof setInterval> | undefined;
  let failing = true;
  let reads = 0;
  try {
    await page.route("**/api/session-log?*", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      reads++;
      await route
        .fulfill(
          failing
            ? {
                status: 503,
                json: { error: "Session read unavailable" },
              }
            : {
                json: {
                  model: null,
                  display: null,
                  path: null,
                  system_prompt: null,
                  entries: [
                    {
                      id: "recovered",
                      message: {
                        role: "user",
                        content: "Recovered conversation",
                      },
                    },
                  ],
                  total: 1,
                  next_before: null,
                },
              },
        )
        .catch(() => undefined);
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 80);
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(
      page.getByText("Session read unavailable", { exact: true }),
    ).toBeVisible();
    await expect.poll(() => reads).toBeGreaterThan(1);
    await expect(
      page.getByText("Session read unavailable", { exact: true }),
    ).toBeVisible();
    failing = false;
    await expect(
      page.getByText("Recovered conversation", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Session read unavailable", { exact: true }),
    ).toHaveCount(0);
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

test("rewinding hides a later conversation error while the earlier page is still loading", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let earlierStarted = false;
  try {
    const earlier = fixture.service.research().state_version;
    fixture.store.mutate(
      fixture.research.research_id,
      "research_changed",
      (m) => {
        m.research.researcher_refresh_count += 1;
      },
    );
    await page.route("**/api/session-log?*", async (route) => {
      const frame = Number(
        new URL(route.request().url()).searchParams.get("as_of"),
      );
      if (frame > earlier) {
        await route.fulfill({
          status: 503,
          json: { error: "Later conversation failed" },
        });
        return;
      }
      earlierStarted = true;
      await gate;
      await route
        .fulfill({
          json: {
            model: null,
            display: null,
            path: null,
            system_prompt: null,
            entries: [
              {
                id: "earlier",
                message: { role: "user", content: "Earlier conversation" },
              },
            ],
            total: 1,
            next_before: null,
          },
        })
        .catch(() => undefined);
    });
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(
      page.getByText("Later conversation failed", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("slider", { name: "History event sequence" })
      .fill(String(earlier));
    await expect.poll(() => earlierStarted).toBe(true);
    await expect(
      page.getByText("Later conversation failed", { exact: true }),
    ).toHaveCount(0);
    release();
    await expect(
      page.getByText("Earlier conversation", { exact: true }),
    ).toBeVisible();
  } finally {
    release();
    await page.close();
    await fixture.close();
  }
});

test("Show earlier works during continuous updates and retries without duplicating entries", async ({
  page,
}) => {
  const fixture = await connectionFixture();
  let olderRequests = 0;
  let updates: ReturnType<typeof setInterval> | undefined;
  try {
    await page.route("**/api/session-log?*", async (route) => {
      const before = new URL(route.request().url()).searchParams.get("before");
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (before && ++olderRequests === 1) {
        await route.fulfill({
          status: 503,
          json: { error: "Older page unavailable" },
        });
        return;
      }
      await route.fulfill({
        json: {
          model: null,
          display: null,
          path: null,
          system_prompt: null,
          entries: [
            {
              id: before ? "older" : "recent",
              message: {
                role: "user",
                content: before ? "Older record" : "Recent record",
              },
            },
          ],
          total: 101,
          next_before: before ? null : 1,
        },
      });
    });
    updates = setInterval(() => {
      fixture.store.mutate(
        fixture.research.research_id,
        "research_changed",
        (m) => {
          m.research.researcher_refresh_count += 1;
        },
      );
    }, 80);
    await page.goto(fixture.url.replace("/?", "/agents?agent=researcher&"));
    await expect(
      page.getByText("Recent record", { exact: true }),
    ).toBeVisible();
    const earlier = page.locator(".session-earlier button");
    await expect(earlier).toBeEnabled({ timeout: 1500 });
    await earlier.click();
    await expect(
      page.getByText("Older page unavailable", { exact: true }),
    ).toBeVisible();
    await earlier.click();
    await expect(page.getByText("Older record", { exact: true })).toBeVisible();
    await expect(page.getByText("Recent record", { exact: true })).toHaveCount(
      1,
    );
    expect(olderRequests).toBe(2);
    await expect(
      page.getByText("Older page unavailable", { exact: true }),
    ).toHaveCount(0);
  } finally {
    clearInterval(updates);
    await page.close();
    await fixture.close();
  }
});

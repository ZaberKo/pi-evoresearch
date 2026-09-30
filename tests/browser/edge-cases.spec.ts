import ts from "typescript";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { baselineFixture } from "../support/baseline.js";
import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../../src/store/index.js";
import { ResearchService } from "../../src/supervisor/service.js";
import { startServer } from "../../src/server/index.js";
import { mergeConfig } from "../../src/config/index.js";
import type {
  Research,
  TaskLimits,
  TaskSpec,
} from "../../src/protocol/index.js";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "evo-browser-audit-")),
    store = new Store(join(root, "state.db"));
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const research: Research = {
    baseline: baselineFixture(root),
    research_id: "auditresearch",
    directory: root,
    ...researchFixtureDocuments({
      repo: root,
      title: "Connection audit",

      base_branch: "evo-baseline-aaaaaaa",
      primary: [{ key: "loss", direction: "min", description: "Loss" }],
      auxiliary: [],
      limits,
    } as unknown as TaskSpec),
    config: mergeConfig({ dashboard_port: 0 }),
    status: "running",
    pause_reason: null,
    created_at: Date.now(),
    state_version: 0,
    worker_launches: 0,
    researcher_refresh_count: 1,
    researcher_session: null,
    researcher_status: "idle",
    limits,
    api_address: null,
    instance_id: "audit-instance",
    process_id: null,
    process_start_identity: null,
    last_error: null,
  };
  store.createResearch(research);
  const service = new ResearchService(store, research.research_id);
  const server = await startServer(store, service, {
    webDirectory: resolve("dist/web"),
  });
  return {
    service,
    deliverPending() {
      const messages = store.messages(research.research_id, true);
      const path = join(root, "researcher.jsonl");
      const content =
        messages
          .map((message, index) =>
            JSON.stringify({
              type: "custom_message",
              id: `notice-${index}`,
              parentId: index ? `notice-${index - 1}` : null,
              timestamp: new Date().toISOString(),
              customType: "evoresearch-inbox",
              content: message.text,
              display: true,
              details: { message_ids: [message.message_id] },
            }),
          )
          .join("\n") + "\n";
      writeFileSync(path, content);
      store.watermark(
        research.research_id,
        "researcher",
        service.research().state_version,
        path,
        Buffer.byteLength(content),
      );
      service.acknowledge(
        messages.map((m) => m.message_id),
        {
          role: "researcher",
          token: store.issueToken(research.research_id, "researcher"),
        },
        "delivered",
      );
    },
    stop: () =>
      store.mutate(research.research_id, "supervisor_closed", (m) => {
        m.research.status = "stopped";
        m.research.researcher_status = "stopped";
      }),
    url:
      server.address +
      "/?research=" +
      research.research_id +
      "#token=" +
      store.issueToken(research.research_id, "admin"),
    async close() {
      await server.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("fits the Agents canvas on wide desktops and uses consistent node scale and visible legends", async ({
  page,
}, testInfo) => {
  const f = await fixture();
  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto(f.url);
    const canvas = page.getByLabel("Agent delegation canvas");
    const agent = canvas.locator(".agent-node").first();
    const history = page.getByRole("group", { name: "Recorded history" });
    await expect(agent).toBeVisible();
    for (const viewport of [
      { width: 3840, height: 2160 },
      { width: 1920, height: 960 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(agent).toBeInViewport({ ratio: 1 });
      await expect
        .poll(async () => {
          const frame = await canvas.boundingBox();
          const bar = await history.boundingBox();
          return frame && bar ? frame.y + frame.height <= bar.y + 1 : false;
        })
        .toBe(true);
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollHeight <= innerHeight + 1,
          ),
        )
        .toBe(true);
    }
    await page.setViewportSize({ width: 1920, height: 960 });
    await expect(agent).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: testInfo.outputPath("agents-wide.png") });
    const agentWidth = await agent.evaluate(
      (element) => getComputedStyle(element).width,
    );
    await expect
      .poll(async () => (await agent.boundingBox())?.width)
      .toBeCloseTo(264, 1);
    await page.getByRole("link", { name: "Population", exact: false }).click();
    const candidate = page.locator(".population-canvas .candidate").first();
    await expect(candidate).toBeVisible();
    expect(
      await candidate.evaluate((element) => getComputedStyle(element).width),
    ).toBe(agentWidth);
    await expect
      .poll(async () => (await candidate.boundingBox())?.width)
      .toBeCloseTo(264, 1);
    const legend = page.locator(".legend-edge:not(.highlighted)");
    for (const theme of ["dark", "light"] as const) {
      if (theme === "light")
        await page
          .getByRole("button", { name: "Switch to light theme" })
          .click();
      expect(
        await legend.evaluate(
          (element) => getComputedStyle(element).backgroundColor,
        ),
      ).not.toBe("rgba(0, 0, 0, 0)");
    }
    await page.getByRole("link", { name: "Results", exact: false }).click();
    const explanation = page.getByText(
      "Points show measured results; step lines show the best value so far.",
      { exact: true },
    );
    await expect(explanation).toHaveCount(1);
    await expect(page.locator(".chart-grid")).not.toContainText("step line");
    await expect(page.locator(".chart-grid .chart-description")).toHaveText([
      "Loss",
    ]);
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page.getByText("Research instructions", { exact: true }).click();
    await expect(page.locator(".research-instructions")).toHaveAttribute(
      "open",
      "",
    );
    await expect(canvas).toBeVisible();
    await page.getByText("Research instructions", { exact: true }).click();
    await page.setViewportSize({ width: 960, height: 640 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollHeight > innerHeight,
        ),
      )
      .toBe(true);
  } finally {
    await f.close();
  }
});

test("recovers after the first connection handshake has a transient network failure", async ({
  page,
}) => {
  const f = await fixture();
  let metaRequests = 0;
  try {
    await page.route("**/api/meta", (route) =>
      ++metaRequests === 1 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.goto(f.url);
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible({ timeout: 8000 });
    expect(metaRequests).toBeGreaterThanOrEqual(2);
  } finally {
    await page.close();
    await f.close();
  }
});
test("keeps retrying if the first reconnect handshake also fails", async ({
  page,
}) => {
  const f = await fixture();
  let metaRequests = 0,
    streams = 0;
  try {
    await page.route("**/api/meta", (route) =>
      ++metaRequests === 2 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.route("**/api/events?*", (route) =>
      ++streams === 1 ? route.abort("connectionfailed") : route.continue(),
    );
    await page.goto(f.url);
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible({ timeout: 10000 });
    expect(metaRequests).toBeGreaterThanOrEqual(3);
  } finally {
    await page.close();
    await f.close();
  }
});

test("retries bootstrap authentication after a temporary transport failure", async ({
  page,
}) => {
  const f = await fixture();
  let loginRequests = 0;
  try {
    await page.route("**/api/session", (route) =>
      ++loginRequests === 1
        ? route.abort("connectionfailed")
        : route.continue(),
    );
    await page.goto(f.url);
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible({ timeout: 8000 });
    expect(loginRequests).toBe(2);
    expect(new URL(page.url()).hash).toBe("");
  } finally {
    await page.close();
    await f.close();
  }
});
test("recovers live updates when an event-triggered snapshot returns a temporary server error", async ({
  page,
}) => {
  const f = await fixture();
  let snapshotRequests = 0;
  try {
    await page.route("**/api/snapshot", (route) =>
      ++snapshotRequests === 2
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "Temporarily unavailable" }),
          })
        : route.continue(),
    );
    await page.goto(f.url);
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible();
    f.service.message("A recovered observation", "queue", "audit-observation");
    await expect(page.getByRole("alert")).toContainText(
      "Temporarily unavailable",
    );
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible({ timeout: 8000 });
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    await expect(
      page.getByText("A recovered observation", { exact: true }),
    ).toBeVisible();
    expect(snapshotRequests).toBeGreaterThanOrEqual(3);
  } finally {
    await page.close();
    await f.close();
  }
});

test("refreshes a burst of research changes from one latest-sequence notification", async ({
  page,
}) => {
  const f = await fixture();
  let snapshotRequests = 0;
  try {
    await page.route("**/api/snapshot", (route) => {
      snapshotRequests++;
      return route.continue();
    });
    await page.goto(f.url);
    await expect(
      page.getByText("Supervisor connected", { exact: true }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    for (let i = 0; i < 40; i++)
      f.service.message("Batch observation " + i, "queue", "batch-" + i);
    await expect(
      page.getByText("Batch observation 0", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Batch observation 39", { exact: true }),
    ).toBeVisible();
    expect(snapshotRequests).toBe(2);
  } finally {
    await page.close();
    await f.close();
  }
});

test("an open dashboard becomes read-only when the research stops", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(f.url);
    await page.getByRole("link", { name: "Agents", exact: false }).click();
    await page
      .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
      .click();
    const input = page.getByLabel("Message Researcher", { exact: true });
    await expect(input).toBeEnabled();
    await input.fill("An unsent observation");
    f.stop();
    await expect(input).toBeDisabled();
    await expect(input).toHaveValue("An unsent observation");
    await expect(
      page.getByRole("button", { name: "Compact context" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText("Saved research · read only", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
    await f.close();
  }
});

test("page and Agent URLs survive refresh and browser history; notifications appear once in the conversation", async ({
  page,
}) => {
  const f = await fixture();
  try {
    await page.goto(
      f.url
        .replace("/?", "/agents?")
        .replace("#token=", "&agent=researcher#token="),
    );
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await expect(page).toHaveURL(/\/agents\?.*agent=researcher$/);
    f.service.message("A delivered notification", "queue", "notice");
    await expect(page.locator(".pending-message")).toContainText(
      "A delivered notification",
    );
    f.deliverPending();
    await expect(page.locator(".pending-message")).toHaveCount(0);
    await expect(
      page.getByText("A delivered notification", { exact: true }),
    ).toHaveCount(1);
    await expect(page.locator(".session-entry.notification")).toContainText(
      "A delivered notification",
    );
    await page.reload();
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await page
      .getByRole("button", { name: "Close Agent conversation" })
      .click();
    await page.getByRole("link", { name: "Results", exact: false }).click();
    await expect(page).toHaveURL(/\/results\?/);
    await page.getByRole("link", { name: "Settings", exact: false }).click();
    await expect(page).toHaveURL(/\/settings\?/);
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: "Metric progress" }),
    ).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel("Agent delegation canvas")).toBeVisible();
    await page.goBack();
    await expect(page.getByLabel("Message Researcher")).toBeVisible();
    await page.goForward();
    await expect(page.getByLabel("Message Researcher")).toHaveCount(0);
  } finally {
    await page.close();
    await f.close();
  }
});

test("LAN HTTP can submit dashboard commands without randomUUID", async ({
  page,
}) => {
  const source = ts.transpileModule(
    readFileSync(resolve("web/src/lib/api.ts"), "utf8"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ES2022,
      },
    },
  ).outputText;
  const requests: Record<string, unknown>[] = [];
  await page.route("http://192.0.2.1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api.js")
      return route.fulfill({
        contentType: "application/javascript",
        body: source,
      });
    if (path === "/api/commands") {
      requests.push(route.request().postDataJSON());
      return route.fulfill({
        contentType: "application/json",
        body: '{"commit_seq":1}',
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: "<html><body>LAN fixture</body></html>",
    });
  });
  await page.goto("http://192.0.2.1/");
  const result = await page.evaluate(async () => {
    const path = "/api.js";
    const { command } = await import(path);
    await command("pause");
    await command("message", { text: "/compact", mode: "queue" });
    return { secure: window.isSecureContext, uuid: typeof crypto.randomUUID };
  });
  expect(result).toEqual({ secure: false, uuid: "undefined" });
  expect(requests.map((request) => request.command)).toEqual([
    "pause",
    "message",
  ]);
  expect(requests[0]!.request_id).toMatch(/^[0-9a-f]{32}$/);
  expect(requests[1]!.request_id).not.toBe(requests[0]!.request_id);
});

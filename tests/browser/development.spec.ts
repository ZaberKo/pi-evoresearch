import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import type { Snapshot } from "../../src/protocol/index.js";

for (const status of ["running", "paused", "stopped"] as const)
  test(`Dashboard ${status} demo starts on an available port and cleans up on shutdown`, async ({
    browser,
  }) => {
    // If another application already owns 5173, leave it alone; otherwise occupy it.
    const occupied = createServer();
    await new Promise<void>((done, reject) => {
      occupied.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") done();
        else reject(error);
      });
      occupied.listen(5173, "127.0.0.1", done);
    });
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        resolve("src/dev/main.ts"),
        "dashboard",
        ...(status === "running" ? [] : [status]),
      ],
      { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    let startupError: Error | undefined;
    child.once("error", (error) => {
      startupError = error;
    });
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    const exited = new Promise<void>((done) =>
      child.once("exit", () => done()),
    );
    try {
      await expect
        .poll(
          () => {
            if (startupError) throw startupError;
            if (child.exitCode !== null || child.signalCode !== null)
              throw new Error("Dashboard exited during startup.\n" + output);
            return /https:\/\/127\.0\.0\.1:\d+\/#token=[a-z0-9]+/.test(output);
          },
          { timeout: 15000 },
        )
        .toBe(true);
      const link = output.match(
        /https:\/\/127\.0\.0\.1:\d+\/#token=[a-z0-9]+/,
      )![0];
      const origin = new URL(link).origin;
      const root = resolve(".evoresearch-fixtures");
      const runs = readdirSync(root).filter((name) =>
        name.startsWith(`run-${child.pid}-`),
      );
      expect(runs).toHaveLength(1);
      const runtimeDirectory = resolve(root, runs[0]!);
      expect(existsSync(resolve(runtimeDirectory, "state.sqlite"))).toBe(true);
      let researchDirectory = "";
      let backendAddress = "";
      expect(new URL(link).port).not.toBe("5173");
      for (const hostname of ["127.0.0.1", "localhost"]) {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          let hmrConnected = false;
          page.on("websocket", (socket) =>
            socket.on("framereceived", ({ payload }) => {
              if (String(payload).includes('"type":"connected"'))
                hmrConnected = true;
            }),
          );
          const url = new URL(link);
          url.hostname = hostname;
          await page.goto(url.href);
          await expect(
            page.getByText(
              status === "stopped" ? "Saved research · read only" : "Connected",
              { exact: true },
            ),
          ).toBeVisible();
          expect(new URL(page.url()).hash).toBe("");
          await page.getByRole("link", { name: /Results/ }).click();
          const scatter = page.locator(".frontier-plot");
          const line = scatter.locator(".frontier-curve");
          const parallel = page.getByRole("img", {
            name: "Pareto frontier parallel coordinates",
          });
          const analysisCard = page.locator(".results-analysis-card");
          const frontierCard = page.locator(".frontier-card");
          const memory = page.getByRole("checkbox", {
            name: "memory_mb",
            exact: true,
          });
          const latency = page.getByRole("checkbox", {
            name: "latency_ms",
            exact: true,
          });
          await expect(parallel).toBeVisible();
          await expect(scatter).toHaveCount(0);
          await expect(frontierCard).toContainText("7 on frontier");
          await expect(
            page.locator(".results-frontier + .section-heading"),
          ).toContainText("Metric progress");
          if (status === "running" && hostname === "127.0.0.1") {
            await expect
              .poll(() =>
                parallel.evaluate((svg: SVGSVGElement) =>
                  Math.abs(
                    svg.getBoundingClientRect().width -
                      svg.viewBox.baseVal.width,
                  ),
                ),
              )
              .toBeLessThan(1);
            const parallelHeight = (await parallel.boundingBox())!.height;
            const cardHeight = (await analysisCard.boundingBox())!.height;
            await expect(
              analysisCard
                .getByRole("button", { name: "Reset zoom" })
                .locator("svg"),
            ).toHaveClass(/lucide-scan/);
            await memory.uncheck();
            await expect(line).toBeVisible();
            await expect(parallel).toHaveCount(0);
            await expect(scatter.locator(".frontier-point")).toHaveCount(4);
            await expect(frontierCard).toContainText("4 on frontier");
            const vertices = (await line.getAttribute("d"))!
              .slice(1)
              .split("L");
            expect(vertices).toHaveLength(4);
            expect(new Set(vertices)).toEqual(
              new Set(
                await scatter
                  .locator(".frontier-point")
                  .evaluateAll((points) =>
                    points.map(
                      (point) =>
                        point.getAttribute("cx") +
                        "," +
                        point.getAttribute("cy"),
                    ),
                  ),
              ),
            );
            await expect
              .poll(async () =>
                Math.abs(
                  (await scatter.boundingBox())!.height - parallelHeight,
                ),
              )
              .toBeLessThan(2);
            await expect
              .poll(async () =>
                Math.abs(
                  (await analysisCard.boundingBox())!.height - cardHeight,
                ),
              )
              .toBeLessThan(2);
            await latency.uncheck();
            await expect(scatter).toHaveAttribute(
              "aria-label",
              "accuracy measured results",
            );
            await expect
              .poll(async () =>
                Math.abs(
                  (await scatter.boundingBox())!.height - parallelHeight,
                ),
              )
              .toBeLessThan(2);
            await latency.check();
            await memory.check();
            await expect(frontierCard).toContainText("7 on frontier");
          }
          const p95 = page.getByRole("checkbox", { name: "p95_latency_ms" });
          await expect(p95).not.toBeChecked();
          await p95.check();
          await expect(
            page.getByRole("img", {
              name: "p95_latency_ms measured results and historical best",
            }),
          ).toBeVisible();
          await expect(parallel.locator(".metric-axis")).toHaveCount(4);
          await expect(scatter).toHaveCount(0);
          if (status === "running" && hostname === "127.0.0.1") {
            const cards = page.locator(".chart-grid > .chart-card");
            await expect(cards).toHaveCount(4);
            for (const [width, columns] of [
              [390, 1],
              [1280, 2],
              [2880, 4],
            ] as const) {
              await page.setViewportSize({ width, height: 1000 });
              await expect
                .poll(() =>
                  cards.evaluateAll((items) => {
                    const top = items[0]!.getBoundingClientRect().top;
                    return items.filter(
                      (item) => item.getBoundingClientRect().top === top,
                    ).length;
                  }),
                )
                .toBe(columns);
            }
            await expect(
              page.getByRole("button", { name: "Shortcuts" }),
            ).toBeVisible();
            await expect(
              page.getByRole("region", { name: "Chart shortcuts" }),
            ).toBeHidden();
            const tools = cards.first().locator(".result-plot-tools");
            expect(await tools.getByRole("button").allTextContents()).toEqual([
              "Navigate",
              "Select points",
              "",
            ]);
            const reset = tools.getByRole("button", { name: "Reset zoom" });
            await expect(reset).toBeDisabled();
            await expect(reset.locator("svg")).toHaveClass(/lucide-scan/);
            await expect(tools).toHaveCSS("border-top-style", "solid");
            await expect(tools.locator(".result-plot-fit")).toHaveCSS(
              "border-left-style",
              "solid",
            );
          }
          await memory.uncheck();
          await latency.uncheck();
          await expect(
            page.getByRole("img", {
              name: "accuracy versus p95_latency_ms",
              exact: true,
            }),
          ).toBeVisible();
          if (status === "running" && hostname === "127.0.0.1") {
            const height = () =>
              scatter.evaluate(
                (svg: SVGSVGElement) => svg.viewBox.baseVal.height,
              );
            await expect.poll(height).toBeGreaterThan(400);
            await page.setViewportSize({ width: 1440, height: 1000 });
            await expect.poll(height).toBeLessThan(400);
            const scatterCard = page
              .locator(".chart-card")
              .filter({ has: scatter });
            await expect
              .poll(async () =>
                Math.abs(
                  (await scatterCard.boundingBox())!.height -
                    (await frontierCard.boundingBox())!.height,
                ),
              )
              .toBeLessThan(1);
          }
          await page
            .locator(".frontier-plot")
            .getByRole("button")
            .first()
            .click();
          await expect(
            page.getByRole("region", { name: "Result summary" }),
          ).toContainText("p95_latency_ms");
          await page
            .getByRole("button", { name: "Close result summary" })
            .click();
          await expect(
            page.getByRole("region", { name: "Result summary" }),
          ).toHaveCount(0);
          await expect.poll(() => hmrConnected).toBe(true);
          const headers = { "X-Evoresearch-Token": url.hash.slice(7) };
          const snapshot: Snapshot = await (
            await context.request.get(url.origin + "/api/snapshot", { headers })
          ).json();
          researchDirectory = snapshot.research.directory;
          const meta = await (
            await context.request.get(url.origin + "/api/meta")
          ).json();
          backendAddress = meta.dashboard.address;
          expect(meta.read_only).toBe(status === "stopped");
          if (hostname === "127.0.0.1")
            expect(snapshot.research.status).toBe(status);
          expect(existsSync(researchDirectory)).toBe(true);
          if (status === "running" && hostname === "127.0.0.1") {
            await page.getByRole("link", { name: "Agents" }).click();
            const worker = snapshot.workers.find(
              ({ description }) =>
                description === "Review padding-aware attention masks",
            )!;
            await page
              .locator(
                `.agents-canvas .react-flow__node[data-id="${worker.worker_id}"]`,
              )
              .click();
            const drawer = page.locator(".agent-context-drawer");
            const reviewCalls = drawer.locator(".session-tool").filter({
              has: page.locator(".session-tool-name", {
                hasText: /^request_review$/,
              }),
            });
            await expect(reviewCalls).toHaveCount(2);
            await expect(reviewCalls.last()).toHaveClass(/unrecorded/);
            await reviewCalls.first().locator("summary").click();
            await expect(
              reviewCalls.first().getByLabel("Tool output", { exact: true }),
            ).toContainText("Padding tokens must be excluded");

            await drawer
              .getByRole("button", { name: "Review history" })
              .click();
            await expect(drawer).toContainText(
              "checking the revised padding mask",
            );
            const earlier = snapshot.reviews.find(
              ({ worker_id, decision }) =>
                worker_id === worker.worker_id &&
                decision === "changes_requested",
            )!;
            await drawer
              .getByLabel("Review round", { exact: true })
              .selectOption("review:" + earlier.review_id);
            await expect(
              drawer.locator(".session-tool-name", {
                hasText: /^request_changes$/,
              }),
            ).toBeVisible();
            await drawer
              .getByRole("button", { name: "Close Agent conversation" })
              .click();
          }
          if (status === "running") {
            expect(
              await page.evaluate(
                async () =>
                  (
                    await fetch("/api/commands", {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "X-Evoresearch-Token": sessionStorage.getItem(
                          "evoresearch.dashboard-token",
                        )!,
                      },
                      body: JSON.stringify({
                        command: "pause",
                        request_id: crypto.randomUUID(),
                      }),
                    })
                  ).status,
              ),
            ).toBe(200);
          } else {
            await page.getByRole("link", { name: /Agents/ }).click();
            await page
              .locator('.agents-canvas .react-flow__node[data-id="researcher"]')
              .click();
            await expect(
              page.getByLabel("Message Researcher", { exact: true }),
            ).toBeDisabled();
            if (status === "paused")
              await expect(page.locator(".agent-context-drawer")).toContainText(
                "HTTP 429: Demo model quota exhausted.",
              );
          }
          const foreign = await context.request.post(
            url.origin + "/api/commands",
            {
              headers: { ...headers, Origin: "https://untrusted.example" },
              data: { command: "resume", request_id: "foreign-origin" },
            },
          );
          expect(foreign.status()).toBe(403);
        } finally {
          await context.close();
        }
      }
      child.kill("SIGTERM");
      await expect.poll(() => child.exitCode, { timeout: 5000 }).toBe(0);
      await expect(fetch(origin)).rejects.toThrow();
      await expect(fetch(backendAddress)).rejects.toThrow();
      expect(existsSync(runtimeDirectory)).toBe(false);
      expect(existsSync(researchDirectory)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
        await exited;
        clearTimeout(timeout);
      }
      if (occupied.listening)
        await new Promise<void>((done) => occupied.close(() => done()));
    }
  });

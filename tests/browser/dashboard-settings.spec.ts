import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
import { startServer } from "../../src/server/index.js";
import { connectionFixture } from "./connection-fixture.js";

const credentials = { username: "research", password: "browser-test-password" };
test.use({ httpCredentials: credentials });

for (const basic_auth of [null, credentials])
  test(`Settings shows the running Dashboard configuration instead of the research startup snapshot (basic=${Boolean(basic_auth)})`, async ({
    page,
  }) => {
    const f = await connectionFixture();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      server = await startServer(f.store, f.service, {
        webDirectory: resolve("dist/web"),
        dashboardConfig: {
          host: "0.0.0.0",
          port: 0,
          basic_auth,
          tls: {
            cert_path: resolve("tests/fixtures/dashboard-test-cert.pem"),
            key_path: resolve("tests/fixtures/dashboard-test-key.pem"),
          },
        },
      });
      await page.goto(server.address + "/#token=" + server.browserToken);
      await expect(page.getByText("Connected", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Settings", exact: false }).click();
      const settings = page.locator(".chart-card").filter({
        has: page.getByRole("heading", { name: "Dashboard", exact: true }),
      });
      await expect(settings.locator("dd")).toHaveText([
        "0.0.0.0",
        "Automatic",
        server.address,
        "Configured",
        basic_auth ? "Enabled · token also required" : "Disabled",
      ]);
      if (basic_auth) {
        expect(
          await page.evaluate(
            async () => (await fetch("/api/snapshot")).status,
          ),
        ).toBe(403);
        const requestHeaders: Record<string, string>[] = [];
        page.on("request", async (request) => {
          if (request.url().endsWith("/api/snapshot"))
            requestHeaders.push(await request.allHeaders());
        });
        await page.reload();
        await expect(
          page.getByText("Connected", { exact: true }),
        ).toBeVisible();
        expect(
          requestHeaders.some(
            (headers) =>
              headers["x-evoresearch-token"] === server!.browserToken,
          ),
        ).toBe(true);
        await expect(page.locator("body")).not.toContainText(
          credentials.password,
        );
      }
      expect(f.service.research().config.effective).toMatchObject({
        dashboard: { host: "127.0.0.1", tls: null },
      });
    } finally {
      await page.close();
      await server?.close();
      await f.close();
    }
  });

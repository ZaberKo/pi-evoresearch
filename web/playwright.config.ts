import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "../tests/browser",
  testMatch: "**/*.spec.ts",
  workers: 1,
  timeout: 30000,
  use: {
    headless: true,
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 1000 },
  },
  outputDir: "/tmp/evoresearch-playwright-results",
});

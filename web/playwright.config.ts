import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "../tests",
  testMatch: [
    "browser-dashboard.spec.ts",
    "audit-dashboard.spec.ts",
    "browser-development.spec.ts",
  ],
  workers: 1,
  timeout: 30000,
  use: { headless: true, viewport: { width: 1440, height: 1000 } },
  outputDir: "/tmp/evoresearch-playwright-results",
});

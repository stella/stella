import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import base from "./playwright.config";

export default defineConfig(base, {
  testDir: "./proof",
  workers: 1,
  retries: 0,
  timeout: 240_000,
  outputDir: "test-results/proof",
  reporter: [["list"]],
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
